import type { Envelope, Kind } from "./envelope.ts";
export declare const TASK_V1: "task/v1";
export declare const TASK_BODY_V1: "task-body/v1";
export declare const TASK_OPS: readonly ["claim", "release", "progress", "block", "unblock", "decompose", "handoff", "review_request", "verdict", "done"];
export type TaskOp = (typeof TASK_OPS)[number];
export declare const TASK_STAGES: readonly ["intent", "applied", "refused"];
export type TaskStage = (typeof TASK_STAGES)[number];
/** take-over overrides an expired lease; force overrides a live one (owner-approved). Both carry the new epoch. */
export declare const CLAIM_MODES: readonly ["acquire", "renew", "take-over", "force"];
export declare const PROGRESS_STATES: readonly ["active", "testing", "in_review", "paused"];
export declare const BLOCK_NEEDS: readonly ["owner", "agent", "external"];
export declare const VERDICTS: readonly ["met", "unmet"];
/** A CLEO task id. Same form as presence.ts TASK_RE (the only form task:<id> addresses), capped at 16 characters. */
export declare const TASK_ID_RE: RegExp;
/** An acceptance-criterion alias as CLEO names them (AC1, AC12). */
export declare const AC_RE: RegExp;
/** A relay project slug (relay-stateless PROJECT_RE). */
export declare const TASK_PROJECT_RE: RegExp;
/** Caps: lists in metadata and in the body. Metadata as a whole must also pass envelope checkMetadata (4 KiB, depth 4, 64 keys). */
export declare const TASK_LIMITS: {
    readonly maxList: 50;
    readonly maxSeq: number;
    readonly maxMetaBytes: 2048;
    readonly maxChildren: 20;
    readonly maxAcs: 20;
    readonly maxTitle: 200;
    readonly maxAcText: 500;
    readonly maxNote: 4000;
    readonly maxReason: 2000;
    readonly maxBodyBytes: number;
    readonly maxGrantBytes: 8192;
    readonly maxIntentHorizonMs: number;
};
export interface TaskHolder {
    agent: string;
    session?: string;
}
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
export type TaskMetadata = {
    task: TaskMeta;
};
/** Sorted-key JSON (the same form as crypto.ts canonical), here without node imports. */
export declare function canonicalJson(value: unknown): string;
/** Null when x is a valid metadata.task object; otherwise why not. Unknown fields are refused, so nothing self-asserted
 *  (an actor, an agent, a harness) can ride along and be mistaken for attribution. */
export declare function checkTaskMeta(x: unknown): string | null;
/** Build the envelope metadata for one task message ({ task }), validated. Merge other metadata keys (a cost footer) beside it. */
export declare function buildTaskMetadata(input: TaskMetaInput): TaskMetadata;
export type TaskMetaRead = {
    ok: true;
    task: TaskMeta;
} | {
    ok: false;
    reason: string;
} | null;
/** The task object of an envelope's metadata: null when there is none, else the validated object or why not. Pass the
 *  envelope (its metadata is read) or the metadata object itself. */
export declare function readTaskMeta(source: {
    metadata?: unknown;
} | Record<string, unknown> | undefined | null): TaskMetaRead;
/** The envelope kind and needs_reply a task message is sent with, so it wakes exactly who must act. Intents wake the
 *  authority; refusals answer the requester; a handoff, a review request, an unmet verdict and a block that needs someone
 *  wake their target; every other applied event is kind status (never wakes; it feeds task views). */
export declare function taskEnvelopeKind(t: Pick<TaskMeta, "op" | "stage" | "verdict" | "needs">): {
    kind: Kind;
    needs_reply: boolean;
};
/** The one-line subject a task message carries: "task/v1 T123 claim intent". Readers must use metadata, not this. */
export declare const taskSubject: (t: Pick<TaskMeta, "task" | "op" | "stage">) => string;
/** The task address every live session on the task hears (node.route task:<id>). */
export declare function taskAddress(task: string): string;
/** The AgentMBX idempotency key for a task message (at most 100 characters). AgentMBX already scopes keys by sender, so
 *  (sender, project, task, op, stage, seq) sends once; a retried send after a timeout returns the original message. */
export declare function taskIdempotencyKey(t: Pick<TaskMeta, "task" | "op" | "stage" | "seq" | "project">): string;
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
export declare function taskActor(e: Pick<Envelope, "from" | "sig" | "meta">, o: {
    senderVerified: boolean;
}): TaskActor;
export interface TaskChildSpec {
    title: string;
    acceptance: string[];
}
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
/** Null when x is valid task body content. */
export declare function checkTaskBody(x: unknown): string | null;
/** A readable body: the summary prose, then one fenced machine block a reader can parse back. */
export declare function renderTaskBody(summary: string, content: TaskBodyContent): string;
export type TaskBodyRead = {
    ok: true;
    content: TaskBodyContent;
    summary: string;
} | {
    ok: false;
    reason: string;
} | null;
/** The task body block of a message body: null when there is none; exactly one block is accepted. */
export declare function parseTaskBody(body: string): TaskBodyRead;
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
    holder: {
        agent: string;
        session: string | null;
        epoch: number;
        lease_expires_at: string | null;
        confirmed: true;
        lease_lapsed: boolean;
    } | null;
    /** The claim generation, set by authority applied claims and advanced by their applied decompositions. */
    epoch: number | null;
    /** An unconfirmed self-report (a non-authority applied claim naming its sender). Never fences, never grants holder rights. */
    reported: {
        agent: string;
        session: string | null;
        epoch: number;
        lease_expires_at: string | null;
    } | null;
    /** The confirmed holder's own release: intent only; the holder stays until the authority releases. */
    release_reported: {
        by: string;
        epoch: number | null;
        at: string;
    } | null;
    state: (typeof PROGRESS_STATES)[number] | null;
    pct: number | null;
    blocked: {
        by: string[];
        needs: (typeof BLOCK_NEEDS)[number] | null;
        since: string;
    } | null;
    child_ids: string[];
    reviews: {
        pr: number;
        head: string;
        acs: string[];
        reviewer: string | null;
        by: string;
    }[];
    /** Latest verdict per (pr, head, ac, reviewer). */
    verdicts: {
        pr: number;
        head: string;
        ac: string;
        verdict: (typeof VERDICTS)[number];
        reviewer: string;
        packet_sha256: string;
    }[];
    handoffs: {
        to: string;
        by: string;
        at: string;
    }[];
    done: {
        confirmed: boolean;
        by: string;
        pr: number | null;
        commit: string | null;
    } | null;
    /** Intents not yet answered and not expired, oldest first. An intent is answered by an applied or refused message for the
     *  same op that replies to it (reply_to), or by an applied message for the same op on behalf of the same sender (an
     *  applied claim naming the requester as holder, or the requester's own applied event) sent at or after it. */
    pending: {
        id: string;
        op: TaskOp;
        by: string;
        expires_at: string | null;
    }[];
    refusals: {
        id: string;
        op: TaskOp;
        code: string;
        holder: string | null;
    }[];
    conflicts: string[];
    ignored: {
        id: string;
        reason: string;
    }[];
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
/** Null when a decompose message's metadata children count matches the children its body carries (parseTaskBody content). */
export declare function checkDecomposeChildren(t: Pick<TaskMeta, "op" | "children">, content: TaskBodyContent | null | undefined): string | null;
/** Null when an intent's expires_at is within TASK_LIMITS.maxIntentHorizonMs of the envelope ts that carries it. */
export declare function checkIntentHorizon(t: Pick<TaskMeta, "stage" | "expires_at">, ts: string): string | null;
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
export declare function reduceTaskEvents(task: string, observations: readonly TaskObservation[], o?: ReduceOptions): TaskView;
