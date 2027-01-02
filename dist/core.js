// agentmbx/core: the in-process library surface (send, inbox, read, ack, identity, status) for embedders such as Cleo Code.
// The CLI's send path calls sendMessage below, so the library and the CLI share one implementation: the caller lease
// (withCliIdentity), session taint, the idempotency key, the receipt token, the store busy retry, and the lease-free
// unverified-sender fallback. Every function is synchronous except identity claim/release, which wait for the holder.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fitSubject, MAX_SUBJECT_INPUT, NAME_RE, taskHintFields } from "./envelope.js";
import { addressesHere } from "./nexus-sender.js";
import { DEFAULT_PORT, defaultHome, didWarning, formatFor, idempotencyKvKey, messageReadView, MbxNode, searchHit, trustLabel } from "./node.js";
import { stage } from "./rpc-stages.js";
import { busyTimeoutMs, isStoreBusy, withBusyRetry, withStoreBusyTimeout } from "./store.js";
import { withCliIdentity } from "./cli-identity.js";
import { declaredOriginWarning, readSessionTaint, refuseAgentOrigin, taintSendWarning, UNEVIDENCED_EXTERNAL } from "./session-taint.js";
import { assertKnownRecipients, offlineWarnings, recipientReceipts } from "./receipts.js";
import { hasReceiptToken, issueReceiptToken } from "./receipt-query.js";
import { rosterWarnings } from "./peer-directory.js";
import { assertUrgent, depthWarning, mailRelay, observeMailRead, urgentWarnings, wakeWarnings } from "./mcp.js";
import { findIdentityControl, identityControlReceipt, submitIdentityControl } from "./identity-control.js";
import { listIdentityStatus } from "./identity-status.js";
import { relayFor } from "./relay-client.js";
import { relayState } from "./relay-v2.js";
import { FLEET_SOURCE, fleetRead } from "./fleet.js";
import { fingerprint } from "./crypto.js";
import { version } from "./version.js";
import { nexusStatus as nexusStatusImpl, removeNexusLink, writeNexusLink } from "./nexus-presence.js";
export { MbxNode, defaultHome, DEFAULT_PORT };
export { FLEET_SOURCE };
// T943: the offline retry horizon shared with cleo sync (one value; a return at or beyond it must resync).
export { RESYNC_HORIZON_DAYS, RESYNC_HORIZON_MS } from "./catchup.js";
// task/v1 task-coordination helpers (pure; also exported from agentmbx/relay).
export * from "./task-coord.js";
export const KINDS = ["message", "request", "reply", "status", "decision", "alert", "task"];
/** Exit codes the CLI uses for the same failures, so a library caller can map errors exactly like CLI callers do. */
export const EXIT_CODES = { USAGE: 2, NOT_FOUND: 3, AMBIGUOUS: 4, STORE_BUSY: 5, REFUSED: 6, WAIT_TIMEOUT: 7, TOKEN_ENDED: 8 };
/** One stable error shape thrown by every public core call. code is the original machine-readable reason (USAGE_ERROR,
 *  STORE_BUSY, UNKNOWN_RECIPIENT, IDENTITY_*, IDEMPOTENT_DUPLICATE, ...); exit and exitCode are the CLI's exit code for it;
 *  retryable is true only for STORE_BUSY. The original error is kept as cause, and its extra fields (id, attempts, waitedMs) are copied. */
export class MbxError extends Error {
    code;
    exit;
    exitCode;
    retryable;
    constructor(message, code, exit, cause) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "MbxError";
        this.code = code;
        this.exit = exit;
        this.exitCode = exit;
        this.retryable = code === "STORE_BUSY";
    }
}
export const isMbxError = (error) => error instanceof MbxError;
/**
 * The CLI exit code for any error, the same mapping cliError uses: 5 STORE_BUSY (StoreBusyError or a raw SQLITE_BUSY/LOCKED),
 * 2 usage, 3 NOT_FOUND, 4 AMBIGUOUS_RECIPIENT, 6 owner-grant refusals, 7 WAIT_TIMEOUT, 8 an expired or revoked receipt token, and 1 for everything else, which is
 * what the CLI exits with for UNKNOWN_RECIPIENT, every IDENTITY_* refusal, EMPTY_BODY, URGENT_* and IDEMPOTENT_DUPLICATE.
 */
export function exitCodeFor(error) {
    const e = error;
    if (e instanceof MbxError)
        return e.exit;
    if (isStoreBusy(error) || e?.code === "STORE_BUSY")
        return EXIT_CODES.STORE_BUSY;
    if (typeof e?.exit === "number")
        return e.exit;
    const code = e?.code ?? "";
    if (code === "USAGE_ERROR" || code.startsWith("ERR_PARSE_ARGS_"))
        return EXIT_CODES.USAGE;
    if (code === "NOT_FOUND")
        return EXIT_CODES.NOT_FOUND;
    if (code === "AMBIGUOUS_RECIPIENT")
        return EXIT_CODES.AMBIGUOUS;
    if (code === "OWNER_GRANT_REQUIRED" || code === "OWNER_GRANT_SCOPE")
        return EXIT_CODES.REFUSED;
    if (code === "WAIT_TIMEOUT")
        return EXIT_CODES.WAIT_TIMEOUT;
    if (code === "RECEIPT_TOKEN_EXPIRED" || code === "RECEIPT_TOKEN_REVOKED")
        return EXIT_CODES.TOKEN_ENDED;
    return 1;
}
/** Turn any thrown value into an MbxError, keeping its code (a raw SQLite busy error becomes STORE_BUSY). An MbxError passes through. */
export function toMbxError(error) {
    if (error instanceof MbxError)
        return error;
    const e = error;
    const busy = isStoreBusy(error);
    const code = busy ? "STORE_BUSY" : typeof e?.code === "string" ? e.code : "ERROR";
    const out = new MbxError(e instanceof Error ? e.message : String(error), code, exitCodeFor(busy ? { code: "STORE_BUSY" } : error), error);
    if (e instanceof Error) {
        for (const k of ["id", "attempts", "waitedMs", "outcome"]) {
            const v = e[k];
            if (v !== undefined)
                out[k] = v;
        }
    }
    return out;
}
/** Run a public core call and rethrow anything it throws as an MbxError. */
function guard(fn) { try {
    return fn();
}
catch (e) {
    throw toMbxError(e);
} }
async function guardAsync(fn) { try {
    return await fn();
}
catch (e) {
    throw toMbxError(e);
} }
/** Same shape and code as the CLI's own usage errors (exit 2). */
const usage = (msg) => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };
/** T938: one SQLite busy wait under a caller's deadline (see SendInput.busyDeadlineMs). */
const BUSY_SLICE_MS = 50;
const splitTo = (to) => (Array.isArray(to) ? to : [to]).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
/**
 * The send path the CLI uses (TBD-SEND): lease, taint, idempotency, receipt token and busy retry, with the lease-free
 * unverified-sender fallback when no lease belongs to the caller. Throws MbxError-compatible errors ({ code }).
 */
/** The send path the CLI uses (see sendMessageImpl). Throws only MbxError. */
export function sendMessage(node, input) { return guard(() => sendMessageImpl(node, input)); }
function sendMessageImpl(node, input) {
    const toList = splitTo(input.to);
    if (!toList.length)
        usage("--to is required");
    if (!input.subject && !input.replyTo)
        usage("--subject is required");
    const originArg = input.origin, payload = input.payload, kind = (input.kind ?? "message");
    if (originArg !== undefined && originArg !== "agent" && originArg !== "external")
        usage("--origin must be agent or external");
    if (payload !== undefined && !["agent", "firsthand-outside", "derived-outside"].includes(payload))
        usage("--payload must be agent, firsthand-outside or derived-outside");
    if (!KINDS.includes(kind))
        usage(`--kind must be one of ${KINDS.join("|")}`);
    const body = input.body ?? "";
    // T583: --urgent mentions the resolved recipients so message/reply mail wakes them; refused with status or * before any write
    assertUrgent(!!input.urgent, kind, toList);
    // T205: never create a mailbox by typo; newMailbox deliberately leaves mail for an agent that has not started yet
    // T1162: the kind of the mailbox this send prepares.
    const mailbox = input.mailbox && Object.values(input.mailbox).some((v) => v !== undefined) ? input.mailbox : undefined;
    if (mailbox && !input.newMailbox)
        usage("--mailbox-lifetime, --mailbox-role and --mailbox-task need --new-mailbox");
    if (mailbox && (toList.length !== 1 || !NAME_RE.test(toList[0])))
        usage("--mailbox-lifetime, --mailbox-role and --mailbox-task describe one mailbox on this host: give exactly one recipient, by its name");
    if (!input.replyTo && !input.newMailbox)
        assertKnownRecipients(node, toList);
    const tokenTtl = input.receiptTokenTtlMs;
    if (tokenTtl !== undefined && !(tokenTtl >= 60_000 && tokenTtl <= 365 * 86_400_000))
        usage("--receipt-token-ttl must be 1m to 365d");
    const idemKey = input.idempotencyKey;
    if (idemKey !== undefined && (!idemKey || idemKey.length > 100))
        usage("--idempotency-key must be 1-100 characters");
    const sources = input.sources?.length ? input.sources : undefined;
    // T345: a live taint:<cli>:<session_id> record sends as inherited external. origin external declares this body first-hand.
    const send = (from, unverified = false, scope) => {
        const reply = input.replyTo ? node.read(input.replyTo, from.split("@")[0]) : undefined;
        const taint = scope ? reply ? observeMailRead(node, reply, from, scope, "full", true) : readSessionTaint(node.store, scope.cli, scope.session_id) : null;
        const relay = scope ? mailRelay(node, from, scope, toList, input.project) : undefined;
        if (originArg === "agent" && taint)
            usage(refuseAgentOrigin(taint));
        // T738: outside content needs evidence (a declared outside payload); a bare origin external is agent mail.
        const declared = originArg === "external" && (payload === "firsthand-outside" || payload === "derived-outside");
        // T649: a long subject is truncated (with a warning), not refused
        const fit = fitSubject(input.subject ?? (reply ? (reply.subject.startsWith("Re: ") ? reply.subject : `Re: ${reply.subject}`) : usage("--subject is required")));
        if (fit.truncated && [...(input.subject ?? "")].length > MAX_SUBJECT_INPUT)
            usage(`--subject is over ${MAX_SUBJECT_INPUT} characters`);
        const post = () => node.send({ from, to: toList, project: input.project, subject: fit.subject, hop: relay?.hop,
            body, kind, reply_to: reply?.id ?? null, thread: reply?.thread,
            needs_reply: !!input.needsReply, urgent: !!input.urgent, ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}), refs: input.refs ?? [], unverifiedSender: unverified,
            ...(declared || taint ? { origin: "external" } : originArg === "agent" ? { origin: originArg } : {}),
            ...(!declared && taint ? { external_since: new Date(taint.root).toISOString() } : {}) }, undefined, undefined, undefined, scope, idemKey ? { key: idemKey } : undefined);
        // T1162: the kind first, in the message's transaction. A refused kind throws before anything is sent; a failed send takes the kind back.
        const sent = mailbox ? node.store.tx(() => {
            node.setMailboxKind(toList[0], mailbox, { agent: from.split("@")[0], unverified });
            return post();
        }) : post();
        if (fit.warning)
            sent.warnings.unshift(fit.warning);
        if (originArg === "external" && !declared)
            sent.warnings.push(UNEVIDENCED_EXTERNAL);
        if (relay)
            sent.warnings.push(...depthWarning(sent.envelope), ...relay.warnings);
        if (originArg === "external" && (payload === "firsthand-outside" || payload === "derived-outside"))
            sent.warnings.push(declaredOriginWarning(taint));
        else if (taint)
            sent.warnings.push(taintSendWarning(taint));
        return sent;
    };
    // T735: the same sender and key send once; a repeat answers with the original message (as mbx_send idempotency_key does).
    const idemOf = (sender) => idempotencyKvKey(sender, idemKey);
    const duplicateOf = (sender) => {
        const prev = idemKey ? node.store.get(idemOf(sender)) : undefined;
        if (prev)
            throw Object.assign(new Error(`already sent as ${prev} (same idempotency key)`), { code: "IDEMPOTENT_DUPLICATE", id: prev });
    };
    // TBD-SEND: the message and its idempotency key are stored in one transaction (node.send's once), and the whole
    // attempt is retried while the store is busy. A busy error rolls the attempt back, so a retry starts clean and a
    // key that already committed answers as a duplicate: the same key is never sent twice.
    const duplicateId = (error) => {
        const dup = error;
        return dup?.code === "IDEMPOTENT_DUPLICATE" && dup.id ? dup.id : null;
    };
    let receiptToken, unverified = false;
    stage("send: validate");
    // T969: a `*` or `role:` audience is worked out before the send's write transaction (withAudience), never under its lock.
    const held = (fn) => toList.some((t) => t === "*" || t.startsWith("role:")) ? node.withAudience(fn) : fn();
    const attempt = () => {
        let entered = false;
        try {
            return { sent: held(() => withCliIdentity(node, { as: input.as, cli: input.cli, session: input.session }, (me, descriptor) => {
                    entered = true;
                    stage("send: caller identity and lease checks");
                    duplicateOf(me);
                    stage("send: idempotency key");
                    const sent = send(me, false, { cli: descriptor.cli, session_id: descriptor.session_id,
                        context: input.context, payload, sources });
                    if (input.receiptToken || tokenTtl !== undefined)
                        receiptToken = issueReceiptToken(node, sent.envelope.id, tokenTtl); // TBD-RCPT: same transaction as the send
                    return sent;
                })) };
        }
        catch (error) {
            const dup = duplicateId(error);
            if (dup)
                return { duplicate: dup };
            // Never replay a failed operation or downgrade a reply / explicitly selected session.
            if (entered || input.replyTo || input.cli || input.session || input.context || payload !== undefined || sources
                || error.code !== "IDENTITY_NO_CALLER_LEASE")
                throw error;
            const sender = input.fallbackSender ? input.fallbackSender() : (input.as ?? usage("--as <agent> is required (or run this from inside an agent session with mbx set up)"));
            const prior = idemKey ? node.store.get(idemOf(sender)) : undefined;
            if (prior)
                return { duplicate: prior };
            try {
                const sent = held(() => node.store.tx(() => {
                    const name = sender.split("@")[0];
                    if (node.store.db.prepare("SELECT 1 FROM identity_leases WHERE name=? AND released_at IS NULL").get(name))
                        throw Object.assign(new Error("this sender name is leased; use its owning session or explicitly recover the identity"), { code: "IDENTITY_LEASE_REQUIRED" });
                    if (!node.agents().some(a => a.name === name && a.host === node.host))
                        node.registerAgent(name, { cli: "cli" });
                    duplicateOf(sender);
                    const sent = send(sender, true);
                    // TBD-RCPT: a lease-free sender cannot use its lease to ask for receipts later; give it a per-message token instead.
                    receiptToken = issueReceiptToken(node, sent.envelope.id, tokenTtl);
                    return sent;
                }));
                sent.warnings.push("unverified-sender: no current identity lease; recipients must not treat the claimed name as delegated authority");
                unverified = true;
                return { sent };
            }
            catch (fallbackError) {
                const again = duplicateId(fallbackError);
                if (again)
                    return { duplicate: again };
                throw fallbackError;
            }
        }
    };
    // T939: the work after the send's retry shares its budget and its BUSY_SLICE_MS waits, so a caller's deadline bounds it too.
    const started = Date.now(), budget = input.busyDeadlineMs;
    const busyRetry = (fn) => withBusyRetry(fn, { store: node.store,
        ...(budget === undefined ? {} : { deadlineMs: Math.max(1, budget - (Date.now() - started)), sliceMs: BUSY_SLICE_MS, maxDelayMs: BUSY_SLICE_MS }) });
    const outcome = busyRetry(attempt);
    if ("duplicate" in outcome) {
        const id = outcome.duplicate;
        // TBD-RCPT: only the token's hash is stored, so the first call's token cannot be shown again. When the original send had a
        // token, rotate it and return the new one, so a retry after a timeout still gets a usable token (the earlier token stops working).
        // A busy store rolls the rotation back: this call then commits nothing and answers STORE_BUSY.
        const { row, reissued } = busyRetry(() => ({
            row: node.store.db.prepare("SELECT thread FROM messages WHERE id=?").get(id),
            // The second look is inside the transaction: a token revoked in between stays revoked.
            reissued: hasReceiptToken(node, id) ? node.store.tx(() => hasReceiptToken(node, id) ? issueReceiptToken(node, id, tokenTtl) : undefined) : undefined
        }));
        return { duplicate: true, id, thread: row?.thread ?? null, ref: `mbx:${id}@${node.host}`, recipients: [], warnings: ["duplicate: same idempotency key"],
            ...(reissued ? { receipt_token: reissued, receipt_token_reissued: true } : {}) };
    }
    const r = outcome.sent;
    stage("send: lease release");
    let recipients;
    try {
        recipients = busyRetry(() => recipientReceipts(node, r.envelope.id, r.targets));
    }
    catch (error) {
        if (!isStoreBusy(error) && error.code !== "STORE_BUSY")
            throw error;
        throw Object.assign(new Error(`message ${r.envelope.id} was committed, but the store stayed locked while its delivery receipts were read; do not resend it`, { cause: error }), { code: "STORE_BUSY", id: r.envelope.id, outcome: "committed" });
    }
    stage("send: delivery receipts");
    r.warnings.push(...offlineWarnings(recipients), ...(input.replyTo ? [] : rosterWarnings(node, recipients)), ...wakeWarnings(recipients, r.envelope, !!input.urgent), ...urgentWarnings(r.targets, !!input.urgent));
    stage("send: warnings");
    return { duplicate: false, id: r.envelope.id, thread: r.envelope.thread, ref: `mbx:${r.envelope.id}@${node.host}`, recipients, local: r.local, remote: r.remote,
        warnings: r.warnings, envelope: r.envelope, unverified, ...(r.provenance ? { provenance: r.provenance } : {}), ...(receiptToken ? { receipt_token: receiptToken } : {}) };
}
/** The caller's inbox (read-only; needs the caller's current lease, like agentmbx inbox). */
/** The caller's inbox (see inboxImpl). Throws only MbxError. */
export function inbox(node, sel = {}) { return guard(() => inboxImpl(node, sel)); }
function inboxImpl(node, sel = {}) {
    return withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session, readOnly: true }, (me) => {
        const rows = node.inbox(me, { ...sel, limit: sel.limit ?? 500 });
        return rows.map((m) => {
            const e = JSON.parse(m.envelope);
            return { id: m.id, ts: m.ts, from: m.from_addr, to: addressesHere(node, e, e.to), subject: m.subject, kind: m.kind, thread: m.thread, reply_to: m.reply_to,
                needs_reply: !!e.needs_reply, refs: e.refs, state: m.state ?? "", trust: trustLabel(m), ...taskHintFields(e.meta?.task_refs) };
        });
    });
}
/** Read one message as the CLI read does: records the read and marks it read (T765). text is the framed full view; view is set for metadata/quarantine. */
/** Read one message (see readMessageImpl). Throws only MbxError. */
export function readMessage(node, id, sel = {}) { return guard(() => readMessageImpl(node, id, sel)); }
function readMessageImpl(node, id, sel = {}) {
    const mode = sel.mode ?? "full";
    if (!["full", "metadata", "quarantine"].includes(mode))
        usage("--mode full|metadata|quarantine is for read/thread only");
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
export function ackMessages(node, ids, sel = {}) { return guard(() => ackMessagesImpl(node, ids, sel)); }
function ackMessagesImpl(node, ids, sel = {}) {
    if (!ids.length)
        usage("ack <id>… | --all | --thread <id>");
    return withBusyRetry(() => withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session }, (me) => {
        const acked = [], failed = [];
        for (const id of ids) {
            try {
                acked.push(String(node.ack(id, me, sel.note ?? null, sel.did)));
            }
            catch (e) {
                if (isStoreBusy(e))
                    throw e;
                const err = e;
                failed.push({ id, code: err.code ?? "ERROR", message: err.message ?? String(e) });
            }
        }
        return { acked, failed, warning: didWarning(sel.did) ?? null };
    }), { store: node.store });
}
/** Identities on this host with holder, role, claimable and unread (read-only; same data as agentmbx identity list --json). */
/** Identities on this host (see identityListImpl). Throws only MbxError. */
export function identityList(home = defaultHome(), opts = {}) { return guard(() => identityListImpl(home, opts)); }
function identityListImpl(home = defaultHome(), opts = {}) {
    return listIdentityStatus(home, opts);
}
/** Ask the session's MCP holder to claim (name) or release its identity and wait up to waitMs (0-10000) for the receipt. */
/** Ask the session's MCP holder to claim or release (see identityControlImpl). Rejects only with MbxError. */
export function identityControl(node, action, sel) { return guardAsync(() => identityControlImpl(node, action, sel)); }
async function identityControlImpl(node, action, sel) {
    if (!sel.cli || !sel.session)
        usage("identity commands require --cli and --session");
    if (action === "release" && sel.name)
        usage("release does not accept a target name");
    const wait = sel.waitMs ?? 5000;
    if (!Number.isSafeInteger(wait) || wait < 0 || wait > 10_000)
        usage("--wait-ms must be an integer from 0 to 10000");
    const target = findIdentityControl(node.store, sel.cli, sel.session);
    const request = submitIdentityControl(node.store, target, action, sel.name);
    const deadline = Date.now() + wait;
    let receipt = request;
    while (Date.now() < deadline && receipt.status === "pending") {
        await new Promise((ok) => setTimeout(ok, 50));
        receipt = identityControlReceipt(node.store, request.id) ?? receipt;
    }
    return receipt;
}
/** Host, relay and (with a selection) the caller's unread count. Read-only. */
/** Host, relay and unread count (see statusImpl). Throws only MbxError. */
export function status(node, sel) { return guard(() => statusImpl(node, sel)); }
function statusImpl(node, sel) {
    const relay = relayFor(node);
    const base = { version: version(), host: node.host, home: node.home, host_fp: fingerprint(node.key.publicKey),
        owner_fp: node.ownerPub ? fingerprint(node.ownerPub) : null, relay, relay_state: relay ? relayState(node, relay) : null };
    if (!sel || (!sel.as && !sel.cli))
        return base;
    return withCliIdentity(node, { as: sel.as, cli: sel.cli, session: sel.session, readOnly: true }, (me) => ({ ...base, agent: me, unread: node.unreadCount(me) }));
}
/**
 * T791: the owner's whole fleet as this host last received it from the cloud: every enrolled device (a silent one is red,
 * not absent), its health, and its agents with their CLEO project keys. `source` is always "owner cloud fleet view" and
 * `age_seconds` says how old the copy is; null until this host has synced at contract 4. A view, never authority.
 */
export function fleet(node, now = Date.now()) { return guard(() => fleetRead((k) => node.store.get(k), now)); }
/**
 * T827: link this host to a Cleo Nexus host enrolment (what `agentmbx nexus link` does; CLEO calls either after it enrols
 * this host's Ed25519 key). Only the public enrolment id and the API origin are stored. nexusStatus also returns the
 * host name and public keys CLEO enrols (ed25519_pub, x25519_pub, base64url).
 */
export function nexusLink(node, enrolmentId, apiUrl) { return guard(() => { writeNexusLink(node.home, enrolmentId, apiUrl); return nexusStatusImpl(node); }); }
export function nexusUnlink(node) { return guard(() => removeNexusLink(node)); }
export function nexusStatus(node) { return guard(() => nexusStatusImpl(node)); }
/** Open the mailbox store with the CLI's busy retry (MBX_BUSY_DEADLINE_MS). home defaults to MBX_HOME or ~/.local/share/agentmbx. */
/** Open the mailbox store (see openNodeImpl). Throws only MbxError. */
export function openNode(opts = {}) { return guard(() => openNodeImpl(opts)); }
function openNodeImpl(opts = {}) {
    const home = opts.home ?? defaultHome();
    try {
        JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    }
    catch {
        throw new MbxError(`mailbox is not initialized at ${home}; run agentmbx setup`, "NOT_FOUND", EXIT_CODES.NOT_FOUND);
    }
    const node = withBusyRetry(left => withStoreBusyTimeout(Math.min(busyTimeoutMs(), left), () => new MbxNode(home)));
    node.store.setBusyTimeout(busyTimeoutMs());
    return node;
}
/** A mailbox bound to one selection (as / cli / session). Close it when done; it holds the SQLite store open. */
export class Mailbox {
    node;
    selection;
    constructor(node, selection = {}) { this.node = node; this.selection = selection; }
    send(input) { return sendMessage(this.node, { ...this.selection, ...input }); }
    inbox(opts = {}) { return inbox(this.node, { ...this.selection, ...opts }); }
    /** Search visible subjects and bodies without reading or acknowledging messages. */
    search(query) {
        return guard(() => withCliIdentity(this.node, { ...this.selection, readOnly: true }, me => this.node.search(query, 20, me).map(searchHit)));
    }
    /** Newest visible metadata per task, scoped to a project key or folder. */
    searchTasks(tasks, project) {
        return guard(() => withCliIdentity(this.node, { ...this.selection, readOnly: true }, me => this.node.searchTasks(tasks, me, project)));
    }
    read(id, opts = {}) { return readMessage(this.node, id, { ...this.selection, ...opts }); }
    ack(ids, opts = {}) { return ackMessages(this.node, Array.isArray(ids) ? ids : [ids], { ...this.selection, ...opts }); }
    status() { return status(this.node, this.selection); }
    identities(opts = {}) { return identityList(this.node.home, opts); }
    claim(name, waitMs) { return identityControl(this.node, "claim", { cli: this.selection.cli, session: this.selection.session, name, waitMs }); }
    release(waitMs) { return identityControl(this.node, "release", { cli: this.selection.cli, session: this.selection.session, waitMs }); }
    close() { this.node.close(); }
}
/** Open a mailbox: openMailbox({ home, as, cli, session }). */
export function openMailbox(opts = {}) {
    const { home, ...selection } = opts;
    return new Mailbox(openNode({ home }), selection);
}
