// agentmbx/core: the in-process library surface (send, inbox, read, ack, identity, status) for embedders such as Cleo Code.
// The CLI's send path calls sendMessage below, so the library and the CLI share one implementation: the caller lease
// (withCliIdentity), session taint, the idempotency key, the receipt token, the store busy retry, and the lease-free
// unverified-sender fallback. Every function is synchronous except identity claim/release, which wait for the holder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fitSubject, MAX_SUBJECT_INPUT, NAME_RE, taskHintFields, type Envelope } from "./envelope.ts";
import { addressesHere } from "./nexus-sender.ts";
import { DEFAULT_PORT, defaultHome, didWarning, formatFor, idempotencyKvKey, messageReadView, MbxNode, searchHit, trustLabel, type InboxOptions, type SendProvenanceScope } from "./node.ts";
import type { MessageRow } from "./store.ts";
import { stage } from "./rpc-stages.ts";
import { busyTimeoutMs, isStoreBusy, withBusyRetry, withStoreBusyTimeout } from "./store.ts";
import { withCliIdentity } from "./cli-identity.ts";
import { declaredOriginWarning, readSessionTaint, refuseAgentOrigin, taintSendWarning, UNEVIDENCED_EXTERNAL } from "./session-taint.ts";
import { assertKnownRecipients, offlineWarnings, recipientReceipts, type RecipientReceipt } from "./receipts.ts";
import { hasReceiptToken, issueReceiptToken } from "./receipt-query.ts";
import { rosterWarnings } from "./peer-directory.ts";
import { assertUrgent, depthWarning, mailRelay, observeMailRead, urgentWarnings, wakeWarnings } from "./mcp.ts";
import { findIdentityControl, identityControlReceipt, submitIdentityControl, type IdentityControlReceipt } from "./identity-control.ts";
import { listIdentityStatus } from "./identity-status.ts";
import { relayFor } from "./relay-client.ts";
import { relayState, type RelayState } from "./relay-v2.ts";
import { FLEET_SOURCE, fleetRead, type FleetRead, type FleetReadAgent, type FleetReadHost } from "./fleet.ts";
import { fingerprint } from "./crypto.ts";
import { version } from "./version.ts";
import { nexusStatus as nexusStatusImpl, removeNexusLink, writeNexusLink } from "./nexus-presence.ts";

export { MbxNode, defaultHome, DEFAULT_PORT };
export type { Envelope, MessageRow, RecipientReceipt, IdentityControlReceipt, RelayState, FleetRead, FleetReadHost, FleetReadAgent };
export { FLEET_SOURCE };
// T943: the offline retry horizon shared with cleo sync (one value; a return at or beyond it must resync).
export { RESYNC_HORIZON_DAYS, RESYNC_HORIZON_MS } from "./catchup.ts";
// task/v1 task-coordination helpers (pure; also exported from agentmbx/relay).
export * from "./task-coord.ts";

export type Kind = Envelope["kind"];
export const KINDS: readonly Kind[] = ["message", "request", "reply", "status", "decision", "alert", "task"];

/** Exit codes the CLI uses for the same failures, so a library caller can map errors exactly like CLI callers do. */
export const EXIT_CODES = { USAGE: 2, NOT_FOUND: 3, AMBIGUOUS: 4, STORE_BUSY: 5, REFUSED: 6, WAIT_TIMEOUT: 7, TOKEN_ENDED: 8 } as const;

/** One stable error shape thrown by every public core call. code is the original machine-readable reason (USAGE_ERROR,
 *  STORE_BUSY, UNKNOWN_RECIPIENT, IDENTITY_*, IDEMPOTENT_DUPLICATE, ...); exit and exitCode are the CLI's exit code for it;
 *  retryable is true only for STORE_BUSY. The original error is kept as cause, and its extra fields (id, attempts, waitedMs) are copied. */
export class MbxError extends Error {
  readonly code: string; readonly exit: number; readonly exitCode: number; readonly retryable: boolean;
  constructor(message: string, code: string, exit: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "MbxError"; this.code = code; this.exit = exit; this.exitCode = exit; this.retryable = code === "STORE_BUSY";
  }
}

export const isMbxError = (error: unknown): error is MbxError => error instanceof MbxError;

/**
 * The CLI exit code for any error, the same mapping cliError uses: 5 STORE_BUSY (StoreBusyError or a raw SQLITE_BUSY/LOCKED),
 * 2 usage, 3 NOT_FOUND, 4 AMBIGUOUS_RECIPIENT, 6 owner-grant refusals, 7 WAIT_TIMEOUT, 8 an expired or revoked receipt token, and 1 for everything else, which is
 * what the CLI exits with for UNKNOWN_RECIPIENT, every IDENTITY_* refusal, EMPTY_BODY, URGENT_* and IDEMPOTENT_DUPLICATE.
 */
export function exitCodeFor(error: unknown): number {
  const e = error as { code?: string; exit?: number } | null;
  if (e instanceof MbxError) return e.exit;
  if (isStoreBusy(error) || e?.code === "STORE_BUSY") return EXIT_CODES.STORE_BUSY;
  if (typeof e?.exit === "number") return e.exit;
  const code = e?.code ?? "";
  if (code === "USAGE_ERROR" || code.startsWith("ERR_PARSE_ARGS_")) return EXIT_CODES.USAGE;
  if (code === "NOT_FOUND") return EXIT_CODES.NOT_FOUND;
  if (code === "AMBIGUOUS_RECIPIENT") return EXIT_CODES.AMBIGUOUS;
  if (code === "OWNER_GRANT_REQUIRED" || code === "OWNER_GRANT_SCOPE") return EXIT_CODES.REFUSED;
  if (code === "WAIT_TIMEOUT") return EXIT_CODES.WAIT_TIMEOUT;
  if (code === "RECEIPT_TOKEN_EXPIRED" || code === "RECEIPT_TOKEN_REVOKED") return EXIT_CODES.TOKEN_ENDED;
  return 1;
}

/** Turn any thrown value into an MbxError, keeping its code (a raw SQLite busy error becomes STORE_BUSY). An MbxError passes through. */
export function toMbxError(error: unknown): MbxError {
  if (error instanceof MbxError) return error;
  const e = error as (Error & { code?: string }) | null;
  const busy = isStoreBusy(error);
  const code = busy ? "STORE_BUSY" : typeof e?.code === "string" ? e.code : "ERROR";
  const out = new MbxError(e instanceof Error ? e.message : String(error), code, exitCodeFor(busy ? { code: "STORE_BUSY" } : error), error);
  if (e instanceof Error) {
    for (const k of ["id", "attempts", "waitedMs", "outcome"] as const) { const v = (e as unknown as Record<string, unknown>)[k]; if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v; }
  }
  return out;
}

/** Run a public core call and rethrow anything it throws as an MbxError. */
function guard<T>(fn: () => T): T { try { return fn(); } catch (e) { throw toMbxError(e); } }
async function guardAsync<T>(fn: () => Promise<T>): Promise<T> { try { return await fn(); } catch (e) { throw toMbxError(e); } }

/** Same shape and code as the CLI's own usage errors (exit 2). */
const usage = (msg: string): never => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };
/** Which held identity acts. Pass cli + session (both or neither) when several sessions share the caller, as with --cli/--session. */
export interface Selection { as?: string; cli?: string; session?: string }

export interface SendInput extends Selection {
  /** Absolute project folder or CLEO project id for task: recipients. */
  project?: string;
  to: string | string[];
  subject?: string;
  body?: string;
  kind?: Kind;
  replyTo?: string;
  needsReply?: boolean;
  urgent?: boolean;
  onBehalfOf?: string;
  refs?: string[];
  origin?: "agent" | "external";
  payload?: SendProvenanceScope["payload"];
  context?: string;
  sources?: string[];
  /** 1-100 characters: the same sender and key send once; a repeat answers with the original message. */
  idempotencyKey?: string;
  /** Ask for a receipt token under a lease (a lease-free send always gets one). */
  receiptToken?: boolean;
  /** T1198: the receipt token of this send ends after this many milliseconds (1 minute to 365 days). Asks for a token too. */
  receiptTokenTtlMs?: number;
  /** Allow mail for a mailbox that does not exist yet (CLI --new-mailbox). */
  newMailbox?: boolean;
  /** T1162: what the recipient mailbox is (CLI --mailbox-lifetime, --mailbox-role, --mailbox-task). Needs newMailbox and exactly
   *  one plain recipient on this host. Recorded with the message in one transaction under MbxNode.setMailboxKind's rules: a
   *  refused kind sends nothing. */
  mailbox?: { lifetime?: string; role?: string; task?: string };
  /** Overall budget for the busy-store retry (default: busyDeadlineMs()); the daemon RPC passes the caller's deadline (T929).
   *  T938: a given budget is kept on the clock: SQLite waits at most BUSY_SLICE_MS per attempt, retried until the budget ends. */
  busyDeadlineMs?: number;
  /** Lease-free fallback sender when the caller holds no lease (the CLI passes its --as / session-name resolver). Defaults to input.as. */
  fallbackSender?: () => string;
}

export type SendResult =
  | { duplicate: false; id: string; thread: string; ref: string; recipients: RecipientReceipt[]; local: string[]; remote: string[]; warnings: string[];
      envelope: Envelope; provenance?: unknown; receipt_token?: string; unverified: boolean }
  | { duplicate: true; id: string; thread: string | null; ref: string; recipients: []; warnings: string[]; receipt_token?: string; receipt_token_reissued?: boolean };

/** T938: one SQLite busy wait under a caller's deadline (see SendInput.busyDeadlineMs). */
const BUSY_SLICE_MS = 50;
const splitTo = (to: string | string[]) => (Array.isArray(to) ? to : [to]).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);

/**
 * The send path the CLI uses (TBD-SEND): lease, taint, idempotency, receipt token and busy retry, with the lease-free
 * unverified-sender fallback when no lease belongs to the caller. Throws MbxError-compatible errors ({ code }).
 */
/** The send path the CLI uses (see sendMessageImpl). Throws only MbxError. */
export function sendMessage(node: MbxNode, input: SendInput): SendResult { return guard(() => sendMessageImpl(node, input)); }

function sendMessageImpl(node: MbxNode, input: SendInput): SendResult {
  const toList = splitTo(input.to);
  if (!toList.length) usage("--to is required");
  if (!input.subject && !input.replyTo) usage("--subject is required");
  const originArg = input.origin, payload = input.payload, kind = (input.kind ?? "message") as Kind;
  if (originArg !== undefined && originArg !== "agent" && originArg !== "external") usage("--origin must be agent or external");
  if (payload !== undefined && !["agent", "firsthand-outside", "derived-outside"].includes(payload)) usage("--payload must be agent, firsthand-outside or derived-outside");
  if (!KINDS.includes(kind)) usage(`--kind must be one of ${KINDS.join("|")}`);
  const body = input.body ?? "";
  // T583: --urgent mentions the resolved recipients so message/reply mail wakes them; refused with status or * before any write
  assertUrgent(!!input.urgent, kind, toList);
  // T205: never create a mailbox by typo; newMailbox deliberately leaves mail for an agent that has not started yet
  // T1162: the kind of the mailbox this send prepares.
  const mailbox = input.mailbox && Object.values(input.mailbox).some((v) => v !== undefined) ? input.mailbox : undefined;
  if (mailbox && !input.newMailbox) usage("--mailbox-lifetime, --mailbox-role and --mailbox-task need --new-mailbox");
  if (mailbox && (toList.length !== 1 || !NAME_RE.test(toList[0]!))) usage("--mailbox-lifetime, --mailbox-role and --mailbox-task describe one mailbox on this host: give exactly one recipient, by its name");
  if (!input.replyTo && !input.newMailbox) assertKnownRecipients(node, toList);
  const tokenTtl = input.receiptTokenTtlMs;
  if (tokenTtl !== undefined && !(tokenTtl >= 60_000 && tokenTtl <= 365 * 86_400_000)) usage("--receipt-token-ttl must be 1m to 365d");
  const idemKey = input.idempotencyKey;
  if (idemKey !== undefined && (!idemKey || idemKey.length > 100)) usage("--idempotency-key must be 1-100 characters");
  const sources = input.sources?.length ? input.sources : undefined;
  // T345: a live taint:<cli>:<session_id> record sends as inherited external. origin external declares this body first-hand.
  const send = (from: string, unverified = false, scope?: SendProvenanceScope) => {
    const reply = input.replyTo ? node.read(input.replyTo, from.split("@")[0]) : undefined;
    const taint = scope ? reply ? observeMailRead(node, reply, from, scope, "full", true) : readSessionTaint(node.store, scope.cli, scope.session_id) : null;
    const relay = scope ? mailRelay(node, from, scope, toList, input.project) : undefined;
    if (originArg === "agent" && taint) usage(refuseAgentOrigin(taint));
    // T738: outside content needs evidence (a declared outside payload); a bare origin external is agent mail.
    const declared = originArg === "external" && (payload === "firsthand-outside" || payload === "derived-outside");
    // T649: a long subject is truncated (with a warning), not refused
    const fit = fitSubject(input.subject ?? (reply ? (reply.subject.startsWith("Re: ") ? reply.subject : `Re: ${reply.subject}`) : usage("--subject is required")));
    if (fit.truncated && [...(input.subject ?? "")].length > MAX_SUBJECT_INPUT) usage(`--subject is over ${MAX_SUBJECT_INPUT} characters`);
    const post = () => node.send({ from, to: toList, project: input.project, subject: fit.subject, hop: relay?.hop,
      body, kind, reply_to: reply?.id ?? null, thread: reply?.thread,
      needs_reply: !!input.needsReply, urgent: !!input.urgent, ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}), refs: input.refs ?? [], unverifiedSender: unverified,
      ...(declared || taint ? { origin: "external" as const } : originArg === "agent" ? { origin: originArg } : {}),
      ...(!declared && taint ? { external_since: new Date(taint.root).toISOString() } : {}) }, undefined, undefined, undefined, scope, idemKey ? { key: idemKey } : undefined);
    // T1162: the kind first, in the message's transaction. A refused kind throws before anything is sent; a failed send takes the kind back.
    const sent = mailbox ? node.store.tx(() => {
      node.setMailboxKind(toList[0]!, mailbox as Parameters<MbxNode["setMailboxKind"]>[1], { agent: from.split("@")[0]!, unverified });
      return post();
    }) : post();
    if (fit.warning) sent.warnings.unshift(fit.warning);
    if (originArg === "external" && !declared) sent.warnings.push(UNEVIDENCED_EXTERNAL);
    if (relay) sent.warnings.push(...depthWarning(sent.envelope), ...relay.warnings);
    if (originArg === "external" && (payload === "firsthand-outside" || payload === "derived-outside")) sent.warnings.push(declaredOriginWarning(taint));
    else if (taint) sent.warnings.push(taintSendWarning(taint));
    return sent;
  };
  // T735: the same sender and key send once; a repeat answers with the original message (as mbx_send idempotency_key does).
  const idemOf = (sender: string) => idempotencyKvKey(sender, idemKey!);
  const duplicateOf = (sender: string) => {
    const prev = idemKey ? node.store.get(idemOf(sender)) : undefined;
    if (prev) throw Object.assign(new Error(`already sent as ${prev} (same idempotency key)`), { code: "IDEMPOTENT_DUPLICATE", id: prev });
  };
  // TBD-SEND: the message and its idempotency key are stored in one transaction (node.send's once), and the whole
  // attempt is retried while the store is busy. A busy error rolls the attempt back, so a retry starts clean and a
  // key that already committed answers as a duplicate: the same key is never sent twice.
  const duplicateId = (error: unknown) => {
    const dup = error as { code?: string; id?: string };
    return dup?.code === "IDEMPOTENT_DUPLICATE" && dup.id ? dup.id : null;
  };
  let receiptToken: string | undefined, unverified = false;
  stage("send: validate");
  // T969: a `*` or `role:` audience is worked out before the send's write transaction (withAudience), never under its lock.
  const held = <T>(fn: () => T): T => toList.some((t) => t === "*" || t.startsWith("role:")) ? node.withAudience(fn) : fn();
  const attempt = (): { duplicate: string } | { sent: ReturnType<MbxNode["send"]> } => {
    let entered = false;
    try {
      return { sent: held(() => withCliIdentity(node, { as: input.as, cli: input.cli, session: input.session }, (me, descriptor) => {
        entered = true;
        stage("send: caller identity and lease checks");
        duplicateOf(me);
        stage("send: idempotency key");
        const sent = send(me, false, { cli: descriptor.cli, session_id: descriptor.session_id,
          context: input.context, payload, sources });
        if (input.receiptToken || tokenTtl !== undefined) receiptToken = issueReceiptToken(node, sent.envelope.id, tokenTtl); // TBD-RCPT: same transaction as the send
        return sent;
      })) };
    } catch (error) {
      const dup = duplicateId(error);
      if (dup) return { duplicate: dup };
      // Never replay a failed operation or downgrade a reply / explicitly selected session.
      if (entered || input.replyTo || input.cli || input.session || input.context || payload !== undefined || sources
        || (error as { code?: string }).code !== "IDENTITY_NO_CALLER_LEASE") throw error;
      const sender = input.fallbackSender ? input.fallbackSender() : (input.as ?? usage("--as <agent> is required (or run this from inside an agent session with mbx set up)"));
      const prior = idemKey ? node.store.get(idemOf(sender)) : undefined;
      if (prior) return { duplicate: prior };
      try {
        const sent = held(() => node.store.tx(() => {
          const name = sender.split("@")[0];
          if (node.store.db.prepare("SELECT 1 FROM identity_leases WHERE name=? AND released_at IS NULL").get(name))
            throw Object.assign(new Error("this sender name is leased; use its owning session or explicitly recover the identity"), { code: "IDENTITY_LEASE_REQUIRED" });
          if (!node.agents().some(a => a.name === name && a.host === node.host)) node.registerAgent(name, { cli: "cli" });
          duplicateOf(sender);
          const sent = send(sender, true);
          // TBD-RCPT: a lease-free sender cannot use its lease to ask for receipts later; give it a per-message token instead.
          receiptToken = issueReceiptToken(node, sent.envelope.id, tokenTtl);
          return sent;
        }));
        sent.warnings.push("unverified-sender: no current identity lease; recipients must not treat the claimed name as delegated authority");
        unverified = true;
        return { sent };
      } catch (fallbackError) {
        const again = duplicateId(fallbackError);
        if (again) return { duplicate: again };
        throw fallbackError;
      }
    }
  };
  // T939: the work after the send's retry shares its budget and its BUSY_SLICE_MS waits, so a caller's deadline bounds it too.
  const started = Date.now(), budget = input.busyDeadlineMs;
  const busyRetry = <T>(fn: () => T): T => withBusyRetry(fn, { store: node.store,
    ...(budget === undefined ? {} : { deadlineMs: Math.max(1, budget - (Date.now() - started)), sliceMs: BUSY_SLICE_MS, maxDelayMs: BUSY_SLICE_MS }) });
  const outcome = busyRetry(attempt);
  if ("duplicate" in outcome) {
    const id = outcome.duplicate;
    // TBD-RCPT: only the token's hash is stored, so the first call's token cannot be shown again. When the original send had a
    // token, rotate it and return the new one, so a retry after a timeout still gets a usable token (the earlier token stops working).
    // A busy store rolls the rotation back: this call then commits nothing and answers STORE_BUSY.
    const { row, reissued } = busyRetry(() => ({
      row: node.store.db.prepare("SELECT thread FROM messages WHERE id=?").get(id) as { thread: string } | undefined,
      // The second look is inside the transaction: a token revoked in between stays revoked.
      reissued: hasReceiptToken(node, id) ? node.store.tx(() => hasReceiptToken(node, id) ? issueReceiptToken(node, id, tokenTtl) : undefined) : undefined }));
    return { duplicate: true, id, thread: row?.thread ?? null, ref: `mbx:${id}@${node.host}`, recipients: [], warnings: ["duplicate: same idempotency key"],
      ...(reissued ? { receipt_token: reissued, receipt_token_reissued: true } : {}) };
  }
  const r = outcome.sent;
  stage("send: lease release");
  let recipients: RecipientReceipt[];
  try { recipients = busyRetry(() => recipientReceipts(node, r.envelope.id, r.targets)); }
  catch (error) {
    if (!isStoreBusy(error) && (error as { code?: string }).code !== "STORE_BUSY") throw error;
    throw Object.assign(new Error(`message ${r.envelope.id} was committed, but the store stayed locked while its delivery receipts were read; do not resend it`, { cause: error }),
      { code: "STORE_BUSY", id: r.envelope.id, outcome: "committed" });
  }
  stage("send: delivery receipts");
  r.warnings.push(...offlineWarnings(recipients), ...(input.replyTo ? [] : rosterWarnings(node, recipients)), ...wakeWarnings(recipients, r.envelope, !!input.urgent), ...urgentWarnings(r.targets, !!input.urgent));
  stage("send: warnings");
  return { duplicate: false, id: r.envelope.id, thread: r.envelope.thread, ref: `mbx:${r.envelope.id}@${node.host}`, recipients, local: r.local, remote: r.remote,
    warnings: r.warnings, envelope: r.envelope, unverified, ...(r.provenance ? { provenance: r.provenance } : {}), ...(receiptToken ? { receipt_token: receiptToken } : {}) };
}

/** One inbox entry: the same fields as agentmbx inbox --json. */
export interface InboxItem { id: string; ts: string; from: string; to: string[]; subject: string; kind: string; thread: string; reply_to: string | null;
  /** Up to three task references from this message. Read the full message for project scope. */
  task_refs?: string[];
  needs_reply: boolean; refs: string[]; state: string; trust: string }

/** The caller's inbox (read-only; needs the caller's current lease, like agentmbx inbox). */
/** The caller's inbox (see inboxImpl). Throws only MbxError. */
export function inbox(node: MbxNode, sel: Selection & InboxOptions = {}): InboxItem[] { return guard(() => inboxImpl(node, sel)); }

function inboxImpl(node: MbxNode, sel: Selection & InboxOptions = {}): InboxItem[] {
  return withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session, readOnly: true }, (me) => {
    const rows = node.inbox(me, { ...sel, limit: sel.limit ?? 500 });
    return rows.map((m) => { const e = JSON.parse(m.envelope) as Envelope;
      return { id: m.id, ts: m.ts, from: m.from_addr, to: addressesHere(node, e, e.to), subject: m.subject, kind: m.kind, thread: m.thread, reply_to: m.reply_to,
        needs_reply: !!e.needs_reply, refs: e.refs, state: (m as MessageRow & { state?: string }).state ?? "", trust: trustLabel(m), ...taskHintFields(e.meta?.task_refs) }; });
  });
}

export type ReadMode = "full" | "metadata" | "quarantine";

/** Read one message as the CLI read does: records the read and marks it read (T765). text is the framed full view; view is set for metadata/quarantine. */
/** Read one message (see readMessageImpl). Throws only MbxError. */
export function readMessage(node: MbxNode, id: string, sel: Selection & { mode?: ReadMode } = {}) { return guard(() => readMessageImpl(node, id, sel)); }

function readMessageImpl(node: MbxNode, id: string, sel: Selection & { mode?: ReadMode } = {}): { id: string; message: MessageRow; text: string | null; view: unknown } {
  const mode = sel.mode ?? "full";
  if (!["full", "metadata", "quarantine"].includes(mode)) usage("--mode full|metadata|quarantine is for read/thread only");
  return withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session }, (me, descriptor) => {
    const row = node.read(id, me);
    observeMailRead(node, row, me, descriptor, mode);
    node.markRead([row], me, { mode });
    const scope = { cli: descriptor.cli, session_id: descriptor.session_id };
    const view = mode === "full" ? null : messageReadView(node, row, me, mode, Date.now(), scope);
    return { id: row.id, message: row, text: view ? null : formatFor(node, row, me, scope), view };
  });
}

/** Acknowledge messages; each id is tried on its own like agentmbx ack, so one failure does not hide the rest. */
/** Acknowledge messages (see ackMessagesImpl). Throws only MbxError. */
export function ackMessages(node: MbxNode, ids: string[], sel: Selection & { note?: string; did?: string } = {}) { return guard(() => ackMessagesImpl(node, ids, sel)); }

function ackMessagesImpl(node: MbxNode, ids: string[], sel: Selection & { note?: string; did?: string } = {}): { acked: string[]; failed: { id: string; code: string; message: string }[]; warning: string | null } {
  if (!ids.length) usage("ack <id>… | --all | --thread <id>");
  return withBusyRetry(() => withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session }, (me) => {
    const acked: string[] = [], failed: { id: string; code: string; message: string }[] = [];
    for (const id of ids) {
      try { acked.push(String(node.ack(id, me, sel.note ?? null, sel.did))); }
      catch (e) { if (isStoreBusy(e)) throw e; const err = e as { code?: string; message?: string }; failed.push({ id, code: err.code ?? "ERROR", message: err.message ?? String(e) }); }
    }
    return { acked, failed, warning: didWarning(sel.did) ?? null };
  }), { store: node.store });
}

/** Identities on this host with holder, role, claimable and unread (read-only; same data as agentmbx identity list --json). */
/** Identities on this host (see identityListImpl). Throws only MbxError. */
export function identityList(home: string = defaultHome(), opts: { project?: string; includeRetired?: boolean } = {}) { return guard(() => identityListImpl(home, opts)); }

function identityListImpl(home: string = defaultHome(), opts: { project?: string; includeRetired?: boolean } = {}) {
  return listIdentityStatus(home, opts);
}

/** Ask the session's MCP holder to claim (name) or release its identity and wait up to waitMs (0-10000) for the receipt. */
/** Ask the session's MCP holder to claim or release (see identityControlImpl). Rejects only with MbxError. */
export function identityControl(node: MbxNode, action: "claim" | "release", sel: { cli: string; session: string; name?: string; waitMs?: number }): Promise<IdentityControlReceipt> { return guardAsync(() => identityControlImpl(node, action, sel)); }

async function identityControlImpl(node: MbxNode, action: "claim" | "release", sel: { cli: string; session: string; name?: string; waitMs?: number }): Promise<IdentityControlReceipt> {
  if (!sel.cli || !sel.session) usage("identity commands require --cli and --session");
  if (action === "release" && sel.name) usage("release does not accept a target name");
  const wait = sel.waitMs ?? 5000;
  if (!Number.isSafeInteger(wait) || wait < 0 || wait > 10_000) usage("--wait-ms must be an integer from 0 to 10000");
  const target = findIdentityControl(node.store, sel.cli, sel.session);
  const request = submitIdentityControl(node.store, target, action, sel.name);
  const deadline = Date.now() + wait;
  let receipt: IdentityControlReceipt = request;
  while (Date.now() < deadline && receipt.status === "pending") {
    await new Promise((ok) => setTimeout(ok, 50));
    receipt = identityControlReceipt(node.store, request.id) ?? receipt;
  }
  return receipt;
}

export interface CoreStatus { version: string; host: string; home: string; host_fp: string; owner_fp: string | null; relay: string | null; relay_state: RelayState | null;
  unread?: number; agent?: string }

/** Host, relay and (with a selection) the caller's unread count. Read-only. */
/** Host, relay and unread count (see statusImpl). Throws only MbxError. */
export function status(node: MbxNode, sel?: Selection): CoreStatus { return guard(() => statusImpl(node, sel)); }

function statusImpl(node: MbxNode, sel?: Selection): CoreStatus {
  const relay = relayFor(node);
  const base: CoreStatus = { version: version(), host: node.host, home: node.home, host_fp: fingerprint(node.key.publicKey),
    owner_fp: node.ownerPub ? fingerprint(node.ownerPub) : null, relay, relay_state: relay ? relayState(node, relay) : null };
  if (!sel || (!sel.as && !sel.cli)) return base;
  return withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session, readOnly: true }, (me) => ({ ...base, agent: me, unread: node.unreadCount(me) }));
}

/**
 * T791: the owner's whole fleet as this host last received it from the cloud: every enrolled device (a silent one is red,
 * not absent), its health, and its agents with their CLEO project keys. `source` is always "owner cloud fleet view" and
 * `age_seconds` says how old the copy is; null until this host has synced at contract 4. A view, never authority.
 */
export function fleet(node: MbxNode, now = Date.now()): FleetRead | null { return guard(() => fleetRead((k) => node.store.get(k), now)); }

/**
 * T827: link this host to a Cleo Nexus host enrolment (what `agentmbx nexus link` does; CLEO calls either after it enrols
 * this host's Ed25519 key). Only the public enrolment id and the API origin are stored. nexusStatus also returns the
 * host name and public keys CLEO enrols (ed25519_pub, x25519_pub, base64url).
 */
export function nexusLink(node: MbxNode, enrolmentId: string, apiUrl: string): NexusStatus { return guard(() => { writeNexusLink(node.home, enrolmentId, apiUrl); return nexusStatusImpl(node); }); }
export function nexusUnlink(node: MbxNode): boolean { return guard(() => removeNexusLink(node)); }
export function nexusStatus(node: MbxNode): NexusStatus { return guard(() => nexusStatusImpl(node)); }
export type NexusStatus = ReturnType<typeof nexusStatusImpl>;

/** Open the mailbox store with the CLI's busy retry (MBX_BUSY_DEADLINE_MS). home defaults to MBX_HOME or ~/.local/share/agentmbx. */
/** Open the mailbox store (see openNodeImpl). Throws only MbxError. */
export function openNode(opts: { home?: string } = {}): MbxNode { return guard(() => openNodeImpl(opts)); }

function openNodeImpl(opts: { home?: string } = {}): MbxNode {
  const home = opts.home ?? defaultHome();
  try { JSON.parse(readFileSync(join(home, "config.json"), "utf8")); }
  catch { throw new MbxError(`mailbox is not initialized at ${home}; run agentmbx setup`, "NOT_FOUND", EXIT_CODES.NOT_FOUND); }
  const node = withBusyRetry(left => withStoreBusyTimeout(Math.min(busyTimeoutMs(), left), () => new MbxNode(home)));
  node.store.setBusyTimeout(busyTimeoutMs());
  return node;
}

/** A mailbox bound to one selection (as / cli / session). Close it when done; it holds the SQLite store open. */
export class Mailbox {
  readonly node: MbxNode; readonly selection: Selection;
  constructor(node: MbxNode, selection: Selection = {}) { this.node = node; this.selection = selection; }
  send(input: Omit<SendInput, keyof Selection> & Partial<Selection>): SendResult { return sendMessage(this.node, { ...this.selection, ...input }); }
  inbox(opts: InboxOptions = {}): InboxItem[] { return inbox(this.node, { ...this.selection, ...opts }); }
  /** Search visible subjects and bodies without reading or acknowledging messages. */
  search(query: string) {
    return guard(() => withCliIdentity(this.node, { ...this.selection, readOnly: true },
      me => this.node.search(query, 20, me).map(searchHit)));
  }
  /** Newest visible metadata per task, scoped to a project key or folder. */
  searchTasks(tasks: readonly string[], project: string) {
    return guard(() => withCliIdentity(this.node, { ...this.selection, readOnly: true },
      me => this.node.searchTasks(tasks, me, project)));
  }
  read(id: string, opts: { mode?: ReadMode } = {}) { return readMessage(this.node, id, { ...this.selection, ...opts }); }
  ack(ids: string | string[], opts: { note?: string; did?: string } = {}) { return ackMessages(this.node, Array.isArray(ids) ? ids : [ids], { ...this.selection, ...opts }); }
  status(): CoreStatus { return status(this.node, this.selection); }
  identities(opts: { project?: string; includeRetired?: boolean } = {}) { return identityList(this.node.home, opts); }
  claim(name?: string, waitMs?: number) { return identityControl(this.node, "claim", { cli: this.selection.cli!, session: this.selection.session!, name, waitMs }); }
  release(waitMs?: number) { return identityControl(this.node, "release", { cli: this.selection.cli!, session: this.selection.session!, waitMs }); }
  close(): void { this.node.close(); }
}

/** Open a mailbox: openMailbox({ home, as, cli, session }). */
export function openMailbox(opts: { home?: string } & Selection = {}): Mailbox {
  const { home, ...selection } = opts;
  return new Mailbox(openNode({ home }), selection);
}
