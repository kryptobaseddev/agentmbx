export const TASK_V1 = "task/v1";
export const TASK_BODY_V1 = "task-body/v1";
export const TASK_OPS = ["claim", "release", "progress", "block", "unblock", "decompose", "handoff", "review_request", "verdict", "done"];
export const TASK_STAGES = ["intent", "applied", "refused"];
export const CLAIM_MODES = ["acquire", "renew", "take-over"];
export const PROGRESS_STATES = ["active", "testing", "in_review", "paused"];
export const BLOCK_NEEDS = ["owner", "agent", "external"];
export const VERDICTS = ["met", "unmet"];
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
    maxTitle: 200, maxAcText: 500, maxNote: 4000, maxReason: 2000, maxBodyBytes: 64 * 1024 };
const COMMON = ["v", "op", "stage", "task", "seq", "project", "epoch", "expires_at", "code", "holder", "lease_expires_at"];
/** Fields each op may carry on top of COMMON. */
const OP_FIELDS = {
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
const isPlain = (v) => {
    if (!v || typeof v !== "object" || Array.isArray(v))
        return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
};
const isInt = (v, min, max) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const isInstant = (v) => typeof v === "string" && ISO_INSTANT.test(v) && Number.isFinite(Date.parse(v));
const isStrList = (v, re, max) => Array.isArray(v) && v.length >= 1 && v.length <= max && v.every((x) => typeof x === "string" && re.test(x)) && new Set(v).size === v.length;
const oneOf = (xs, v) => typeof v === "string" && xs.includes(v);
/** A recipient a handoff may name: name@host or role:<role>. */
const isHandoffTarget = (v) => typeof v === "string" && (ADDRESS_RE.test(v) || ROLE_RE.test(v));
/** Sorted-key JSON (the same form as crypto.ts canonical), here without node imports. */
export function canonicalJson(value) {
    if (value === null || typeof value !== "object") {
        if (typeof value === "number" && !Number.isFinite(value))
            throw new Error("canonical: non-finite number");
        return JSON.stringify(value);
    }
    if (Array.isArray(value))
        return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
    const o = value;
    return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}
const utf8Bytes = (s) => new TextEncoder().encode(s).length;
/** Null when x is a valid metadata.task object; otherwise why not. Unknown fields are refused, so nothing self-asserted
 *  (an actor, an agent, a harness) can ride along and be mistaken for attribution. */
export function checkTaskMeta(x) {
    if (!isPlain(x))
        return "bad task: must be a plain object";
    const t = x;
    if (t.v !== TASK_V1)
        return "bad task: v must be " + TASK_V1;
    if (!oneOf(TASK_OPS, t.op))
        return "bad task.op";
    if (!oneOf(TASK_STAGES, t.stage))
        return "bad task.stage";
    const allowed = new Set([...COMMON, ...OP_FIELDS[t.op]]);
    for (const k of Object.keys(t))
        if (!allowed.has(k))
            return "bad task: field " + JSON.stringify(k.slice(0, 40)) + " is not allowed for op " + t.op;
    if (typeof t.task !== "string" || !TASK_ID_RE.test(t.task))
        return "bad task.task: expected a CLEO task id like T123";
    if (!isInt(t.seq, 0, TASK_LIMITS.maxSeq))
        return "bad task.seq";
    if (t.project !== undefined && (typeof t.project !== "string" || !TASK_PROJECT_RE.test(t.project)))
        return "bad task.project";
    if (t.epoch !== undefined && !isInt(t.epoch, 0, TASK_LIMITS.maxSeq))
        return "bad task.epoch";
    if (t.expires_at !== undefined && (t.stage !== "intent" || !isInstant(t.expires_at)))
        return "bad task.expires_at: intents only, an ISO instant";
    if (t.code !== undefined && (t.stage !== "refused" || typeof t.code !== "string" || !CODE_RE.test(t.code)))
        return "bad task.code: refused only";
    if (t.stage === "refused" && t.code === undefined)
        return "bad task: a refused message needs code";
    if (t.holder !== undefined) {
        if (t.op !== "claim" || t.stage === "intent")
            return "bad task.holder: applied or refused claim only";
        if (!isPlain(t.holder))
            return "bad task.holder";
        const h = t.holder;
        if (Object.keys(h).some((k) => k !== "agent" && k !== "session"))
            return "bad task.holder: only agent and session";
        if (typeof h.agent !== "string" || !ADDRESS_RE.test(h.agent))
            return "bad task.holder.agent: expected name@host";
        if (h.session !== undefined && (typeof h.session !== "string" || !SESSION_RE.test(h.session)))
            return "bad task.holder.session";
    }
    if (t.lease_expires_at !== undefined && (t.op !== "claim" || t.stage !== "applied" || !isInstant(t.lease_expires_at)))
        return "bad task.lease_expires_at: applied claim only";
    switch (t.op) {
        case "claim":
            if (t.mode !== undefined && !oneOf(CLAIM_MODES, t.mode))
                return "bad task.mode";
            if (t.stage === "applied" && t.holder === undefined)
                return "bad task: an applied claim names its holder";
            break;
        case "progress":
            if (t.state !== undefined && !oneOf(PROGRESS_STATES, t.state))
                return "bad task.state";
            if (t.pct !== undefined && !isInt(t.pct, 0, 100))
                return "bad task.pct";
            break;
        case "block":
            if (t.blocked_by !== undefined && !isStrList(t.blocked_by, TASK_ID_RE, TASK_LIMITS.maxList))
                return "bad task.blocked_by";
            if (t.needs !== undefined && !oneOf(BLOCK_NEEDS, t.needs))
                return "bad task.needs";
            break;
        case "decompose":
            if (t.children !== undefined && !isInt(t.children, 1, TASK_LIMITS.maxChildren))
                return "bad task.children";
            if (t.child_ids !== undefined && (t.stage !== "applied" || !isStrList(t.child_ids, TASK_ID_RE, TASK_LIMITS.maxChildren)))
                return "bad task.child_ids: applied only";
            if (t.stage === "intent" && t.children === undefined)
                return "bad task: a decompose intent says how many children its body carries";
            if (t.stage === "applied" && t.child_ids === undefined)
                return "bad task: an applied decompose lists child_ids";
            break;
        case "handoff":
            if (!isHandoffTarget(t.to))
                return "bad task.to: expected name@host or role:<role>";
            break;
        case "review_request":
            if (!isInt(t.pr, 1, 1e9))
                return "bad task.pr";
            if (typeof t.head !== "string" || !SHA_RE.test(t.head))
                return "bad task.head: a commit sha";
            if (!isStrList(t.acs, AC_RE, TASK_LIMITS.maxList))
                return "bad task.acs";
            if (t.reviewer !== undefined && !isHandoffTarget(t.reviewer))
                return "bad task.reviewer";
            break;
        case "verdict":
            if (!isInt(t.pr, 1, 1e9))
                return "bad task.pr";
            if (typeof t.head !== "string" || !SHA_RE.test(t.head))
                return "bad task.head: a commit sha";
            if (typeof t.ac !== "string" || !AC_RE.test(t.ac))
                return "bad task.ac";
            if (!oneOf(VERDICTS, t.verdict))
                return "bad task.verdict";
            if (typeof t.packet_sha256 !== "string" || !SHA256_RE.test(t.packet_sha256))
                return "bad task.packet_sha256";
            break;
        case "done":
            if (t.pr !== undefined && !isInt(t.pr, 1, 1e9))
                return "bad task.pr";
            if (t.commit !== undefined && (typeof t.commit !== "string" || !SHA_RE.test(t.commit)))
                return "bad task.commit";
            break;
        case "release":
        case "unblock": break;
    }
    let bytes;
    try {
        bytes = utf8Bytes(canonicalJson(t));
    }
    catch {
        return "bad task: not canonical JSON";
    }
    if (bytes > TASK_LIMITS.maxMetaBytes)
        return "bad task: over " + TASK_LIMITS.maxMetaBytes + " bytes";
    return null;
}
/** Build the envelope metadata for one task message ({ task }), validated. Merge other metadata keys (a cost footer) beside it. */
export function buildTaskMetadata(input) {
    const task = { v: TASK_V1, ...structuredClone(input) };
    const bad = checkTaskMeta(task);
    if (bad)
        throw new Error(bad);
    return { task };
}
/** The task object of an envelope's metadata: null when there is none, else the validated object or why not. Pass the
 *  envelope (its metadata is read) or the metadata object itself. */
export function readTaskMeta(source) {
    if (!source || typeof source !== "object")
        return null;
    const md = !("task" in source) && "metadata" in source ? source.metadata : source;
    if (!isPlain(md) || !("task" in md))
        return null;
    const bad = checkTaskMeta(md.task);
    return bad ? { ok: false, reason: bad } : { ok: true, task: md.task };
}
/** The envelope kind and needs_reply a task message is sent with, so it wakes exactly who must act. Intents wake the
 *  authority; refusals answer the requester; a handoff, a review request, an unmet verdict and a block that needs someone
 *  wake their target; every other applied event is kind status (never wakes; it feeds task views). */
export function taskEnvelopeKind(t) {
    if (t.stage === "intent")
        return { kind: "request", needs_reply: true };
    if (t.stage === "refused")
        return { kind: "reply", needs_reply: false };
    switch (t.op) {
        case "handoff": return { kind: "task", needs_reply: true };
        case "review_request": return { kind: "request", needs_reply: true };
        case "verdict": return { kind: "reply", needs_reply: t.verdict === "unmet" };
        case "block": return t.needs === "owner" || t.needs === "agent" ? { kind: "request", needs_reply: true } : { kind: "status", needs_reply: false };
        default: return { kind: "status", needs_reply: false };
    }
}
/** The one-line subject a task message carries: "task/v1 T123 claim intent". Readers must use metadata, not this. */
export const taskSubject = (t) => TASK_V1 + " " + t.task + " " + t.op + " " + t.stage;
/** The task address every live session on the task hears (node.route task:<id>). */
export function taskAddress(task) {
    if (!TASK_ID_RE.test(task))
        throw new Error("not a CLEO task id: " + JSON.stringify(task.slice(0, 20)));
    return "task:" + task;
}
/** The AgentMBX idempotency key for a task message (at most 100 characters). AgentMBX already scopes keys by sender, so
 *  (sender, project, task, op, stage, seq) sends once; a retried send after a timeout returns the original message. */
export function taskIdempotencyKey(t) {
    const key = TASK_V1 + ":" + (t.project ?? "-") + ":" + t.task + ":" + t.op + ":" + t.stage + ":" + t.seq;
    if (key.length > 100)
        throw new Error("task idempotency key over 100 characters");
    return key;
}
/** Attribute a task message. senderVerified must come from the receiver's own check (MbxNode senderEvidence: the
 *  envelope signature verifies against the host key pinned for sig.host) or, for Nexus, the relay key check; never from
 *  the envelope itself. The task payload is never consulted. */
export function taskActor(e, o) {
    const at = e.from.lastIndexOf("@");
    const agent = at > 0 ? e.from.slice(0, at) : e.from;
    const host = at > 0 ? e.from.slice(at + 1) : "";
    const sv = e.meta?.sender_verification;
    const verification = sv === "leased" || sv === "cloud-delegated" ? sv : "unverified";
    const verified = o.senderVerified === true && !!e.sig && e.sig.host === host && host !== "";
    return { address: e.from, agent, host, host_key: e.sig?.key ?? null, verification,
        on_behalf_of: typeof e.meta?.on_behalf_of === "string" ? e.meta.on_behalf_of : null, verified, leased: verified && verification === "leased" };
}
const FENCE_OPEN = "~~~" + TASK_BODY_V1;
const FENCE_CLOSE = "~~~";
/** Null when x is valid task body content. */
export function checkTaskBody(x) {
    if (!isPlain(x))
        return "bad task body: must be a plain object";
    for (const k of Object.keys(x))
        if (k !== "note" && k !== "reason" && k !== "children")
            return "bad task body: field " + JSON.stringify(k.slice(0, 40));
    if (x.note !== undefined && (typeof x.note !== "string" || x.note.length > TASK_LIMITS.maxNote))
        return "bad task body note";
    if (x.reason !== undefined && (typeof x.reason !== "string" || x.reason.length > TASK_LIMITS.maxReason))
        return "bad task body reason";
    if (x.children !== undefined) {
        if (!Array.isArray(x.children) || x.children.length < 1 || x.children.length > TASK_LIMITS.maxChildren)
            return "bad task body children";
        for (const c of x.children) {
            if (!isPlain(c) || Object.keys(c).some((k) => k !== "title" && k !== "acceptance"))
                return "bad task body child";
            if (typeof c.title !== "string" || !c.title.trim() || c.title.length > TASK_LIMITS.maxTitle || /[\r\n]/.test(c.title))
                return "bad task body child title";
            if (!Array.isArray(c.acceptance) || c.acceptance.length < 1 || c.acceptance.length > TASK_LIMITS.maxAcs
                || c.acceptance.some((a) => typeof a !== "string" || !a.trim() || a.length > TASK_LIMITS.maxAcText))
                return "bad task body child acceptance: 1-" + TASK_LIMITS.maxAcs + " criteria";
        }
    }
    return null;
}
/** A readable body: the summary prose, then one fenced machine block a reader can parse back. */
export function renderTaskBody(summary, content) {
    const bad = checkTaskBody(content);
    if (bad)
        throw new Error(bad);
    if (summary.includes(FENCE_OPEN))
        throw new Error("summary must not contain the task body fence");
    const body = (summary.trim() ? summary.trim() + "\n\n" : "") + FENCE_OPEN + "\n" + JSON.stringify(content, null, 2) + "\n" + FENCE_CLOSE + "\n";
    if (utf8Bytes(body) > TASK_LIMITS.maxBodyBytes)
        throw new Error("task body over " + TASK_LIMITS.maxBodyBytes + " bytes");
    return body;
}
/** The task body block of a message body: null when there is none; exactly one block is accepted. */
export function parseTaskBody(body) {
    const lines = body.split("\n");
    const opens = lines.flatMap((l, i) => (l.trimEnd() === FENCE_OPEN ? [i] : []));
    if (!opens.length)
        return null;
    if (opens.length > 1)
        return { ok: false, reason: "more than one task body block" };
    const start = opens[0];
    const end = lines.findIndex((l, i) => i > start && l.trimEnd() === FENCE_CLOSE);
    if (end < 0)
        return { ok: false, reason: "unterminated task body block" };
    let content;
    try {
        content = JSON.parse(lines.slice(start + 1, end).join("\n"));
    }
    catch {
        return { ok: false, reason: "task body block is not JSON" };
    }
    const bad = checkTaskBody(content);
    return bad ? { ok: false, reason: bad } : { ok: true, content: content, summary: lines.slice(0, start).join("\n").trim() };
}
const emptyView = (task) => ({ task, holder: null, epoch: null, state: null, pct: null, blocked: null, child_ids: [], reviews: [],
    verdicts: [], handoffs: [], done: null, pending: [], refusals: [], conflicts: [], ignored: [] });
/** Fold observations of ONE task into its view. Order: envelope time, then the sender's seq, then id, so the result does
 *  not depend on delivery order (epochs fence; they do not order). Duplicates (same envelope id) are dropped; a sender reusing a seq with a
 *  different payload is a conflict and the later copy is ignored. Holder-side events (progress, block, unblock, release,
 *  decompose, handoff, review_request, done) count only from the current holder or the authority, and only under the
 *  current epoch: an event from an older claim generation is ignored (fencing). A verdict counts from anyone verified
 *  except the current holder (an author never reviews its own task). */
export function reduceTaskEvents(task, observations, o = {}) {
    const v = emptyView(task);
    const now = o.now ?? Date.now();
    const isAuth = (a) => a.verified && (o.isAuthority?.(a) ?? false);
    const seen = new Set();
    const bySeq = new Map();
    const order = [...observations].filter((x) => x.task.task === task).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.task.seq - b.task.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const answered = new Map();
    const pending = [];
    let index = 0;
    for (const x of order) {
        index++;
        const t = x.task;
        if (seen.has(x.id))
            continue;
        seen.add(x.id);
        if (checkTaskMeta(t)) {
            v.ignored.push({ id: x.id, reason: "invalid task metadata" });
            continue;
        }
        if (!x.actor.verified && !o.allowUnverified) {
            v.ignored.push({ id: x.id, reason: "sender not verified" });
            continue;
        }
        const seqKey = x.actor.address + "|" + t.seq;
        const payload = canonicalJson(t);
        const prior = bySeq.get(seqKey);
        if (prior !== undefined) {
            if (prior !== payload)
                v.conflicts.push(x.actor.address + " reused seq " + t.seq + " with a different payload (" + x.id + ")");
            v.ignored.push({ id: x.id, reason: "duplicate seq" });
            continue;
        }
        bySeq.set(seqKey, payload);
        const auth = isAuth(x.actor);
        if (t.stage === "intent") {
            const expired = t.expires_at !== undefined && Date.parse(t.expires_at) <= now;
            if (!expired)
                pending.push({ id: x.id, op: t.op, by: x.actor.address, expires_at: t.expires_at ?? null, at: index });
            continue;
        }
        if (t.stage === "refused") {
            if (!auth) {
                v.ignored.push({ id: x.id, reason: "refusal not from the task authority" });
                continue;
            }
            v.refusals.push({ id: x.id, op: t.op, code: t.code ?? "", holder: t.holder?.agent ?? null });
            answered.set(t.op, index);
            continue;
        }
        // applied
        if (t.op === "claim") {
            const holder = t.holder;
            if (!auth && holder.agent !== x.actor.address) {
                v.ignored.push({ id: x.id, reason: "a claim report names someone other than its sender" });
                continue;
            }
            if (v.epoch !== null && t.epoch !== undefined && t.epoch < v.epoch) {
                v.ignored.push({ id: x.id, reason: "stale epoch " + t.epoch + " < " + v.epoch });
                continue;
            }
            if (v.holder && t.epoch !== undefined && v.epoch === t.epoch && v.holder.agent !== holder.agent) {
                v.conflicts.push("epoch " + t.epoch + " claimed by both " + v.holder.agent + " and " + holder.agent);
                if (!auth || v.holder.confirmed) {
                    v.ignored.push({ id: x.id, reason: "conflicting claim at the same epoch" });
                    continue;
                }
            }
            if (v.holder?.confirmed && !auth) {
                v.ignored.push({ id: x.id, reason: "unconfirmed claim report while a confirmed holder exists" });
                continue;
            }
            v.holder = { agent: holder.agent, session: holder.session ?? null, epoch: t.epoch ?? null, lease_expires_at: t.lease_expires_at ?? null, confirmed: auth };
            v.epoch = t.epoch ?? v.epoch;
            answered.set("claim", index);
            continue;
        }
        if (t.op === "verdict") {
            if (v.holder && v.holder.agent === x.actor.address) {
                v.ignored.push({ id: x.id, reason: "the holder cannot record a verdict on its own task" });
                continue;
            }
            const i = v.verdicts.findIndex((r) => r.pr === t.pr && r.head === t.head && r.ac === t.ac && r.reviewer === x.actor.address);
            const row = { pr: t.pr, head: t.head, ac: t.ac, verdict: t.verdict, reviewer: x.actor.address, packet_sha256: t.packet_sha256 };
            if (i >= 0)
                v.verdicts[i] = row;
            else
                v.verdicts.push(row);
            answered.set("verdict", index);
            continue;
        }
        const fromHolder = v.holder !== null && v.holder.agent === x.actor.address;
        if (!auth && !fromHolder) {
            v.ignored.push({ id: x.id, reason: "not from the holder or the task authority" });
            continue;
        }
        if (v.epoch !== null && t.epoch !== undefined && t.epoch < v.epoch) {
            v.ignored.push({ id: x.id, reason: "stale epoch " + t.epoch + " < " + v.epoch });
            continue;
        }
        if (!auth && v.epoch !== null && t.epoch === undefined) {
            v.ignored.push({ id: x.id, reason: "holder event without an epoch while the claim has one" });
            continue;
        }
        answered.set(t.op, index);
        switch (t.op) {
            case "release":
                v.holder = null;
                break;
            case "progress":
                if (t.state)
                    v.state = t.state;
                if (t.pct !== undefined)
                    v.pct = t.pct;
                break;
            case "block":
                v.blocked = { by: t.blocked_by ?? [], needs: t.needs ?? null, since: x.ts };
                break;
            case "unblock":
                v.blocked = null;
                break;
            case "decompose":
                for (const c of t.child_ids ?? [])
                    if (!v.child_ids.includes(c))
                        v.child_ids.push(c);
                break;
            case "handoff":
                v.handoffs.push({ to: t.to, by: x.actor.address, at: x.ts });
                break;
            case "review_request":
                v.reviews.push({ pr: t.pr, head: t.head, acs: [...t.acs], reviewer: t.reviewer ?? null, by: x.actor.address });
                break;
            case "done":
                v.done = { confirmed: auth, by: x.actor.address, pr: t.pr ?? null, commit: t.commit ?? null };
                break;
        }
    }
    // An intent stays pending until a later applied or refused message for the same op.
    v.pending = pending.filter((p) => (answered.get(p.op) ?? -1) < p.at).map(({ at: _at, ...p }) => p);
    return v;
}
