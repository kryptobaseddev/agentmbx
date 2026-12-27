import { type EncBody } from "./body-encryption.ts";
export declare const KINDS: readonly ["message", "request", "reply", "status", "decision", "alert", "task"];
export type Kind = (typeof KINDS)[number];
export declare const MAX_BODY: number;
export declare const MAX_RELAY_DEPTH = 1000;
export declare const MAX_SUBJECT = 200, MAX_RECIPIENTS = 100, MAX_REFS = 100, MAX_FIELD = 300, MAX_REF = 2048;
/** A sealed body on the wire: base64 of the MAX_BODY plaintext plus the 16-byte AEAD tag. */
export declare const MAX_SEALED_BODY: number;
export declare const NAME_RE: RegExp;
/** `origin`: where the content came from (external = a web page, issue, PR comment, email relayed by an agent);
 *  `hop`: agent-to-agent relay depth, saturated at MAX_RELAY_DEPTH. Both are signed with the envelope.
 *  On external mail (T344), `external_since` is the ROOT exposure time (ISO) and `external_source` says whether the sender
 *  declared the content external itself ("declared", root = its send time) or only inherited the taint of outside
 *  content it read earlier ("inherited", root = when that first-hand content was read). */
/** T894: the project a task ref belongs to. qualified = written project:T####; named = a known project name right before it;
 *  sender = a bare T#### is scoped to the sender's project (project absent when the sender named none). */
export interface TaskScope {
    ref: string;
    project?: string;
    via: "qualified" | "named" | "sender";
}
export interface Meta {
    mentions: string[];
    directives: string[];
    tags: string[];
    task_refs: string[];
    task_scopes?: TaskScope[];
    origin?: "agent" | "external";
    hop?: number;
    project?: string;
    project_key?: string;
    local_names?: string[];
    sender_verification?: SenderVerification;
    external_since?: string;
    external_source?: "declared" | "inherited";
    provenance?: ContentProvenance;
    on_behalf_of?: string;
}
/** How the sending host vouches for the claimed sender (R9). "leased": a local identity lease held on the sending host.
 *  "unverified": no lease. "cloud-delegated": a Cleo Nexus cloud identity (<label>@nexus-<org>) sent through Nexus under a
 *  host grant. Receivers treat cloud-delegated exactly like "unverified" for authority and wake purposes: it is never the
 *  same owner and never stands in for a lease; only an explicit owner policy, wake policy or signed grant admits it (D5/R9). */
export declare const SENDER_VERIFICATIONS: readonly ["unverified", "leased", "cloud-delegated"];
export type SenderVerification = (typeof SENDER_VERIFICATIONS)[number];
/** P1a: optional signed, size-capped structured metadata on the envelope (cost footer, trace id). Plain JSON only. */
export type EnvelopeMetadata = Record<string, unknown>;
export declare const MAX_METADATA_BYTES = 4096, MAX_METADATA_DEPTH = 4, MAX_METADATA_KEYS = 64;
/** The standard cost footer cloud workers attach as metadata (every field optional; extra keys are allowed). */
export interface CostFooterMetadata {
    runtime?: string;
    model?: string;
    sandbox_hours?: number;
    input_tokens?: number;
    output_tokens?: number;
    cached_tokens?: number;
    wall_sec?: number;
    cost_usd?: number;
    trace_id?: string;
    [key: string]: unknown;
}
/** Null when x is valid envelope metadata: a plain JSON object (not null or an array) of JSON-safe values only (string, finite
 *  number, boolean, null, arrays, plain objects), nesting depth <= MAX_METADATA_DEPTH (the top object is depth 1), at most
 *  MAX_METADATA_KEYS keys in total across every nested object, and canonical JSON of at most MAX_METADATA_BYTES UTF-8 bytes. */
export declare function checkMetadata(x: unknown): string | null;
/** How long outside content a session read keeps that session's own sends external, counted from the root exposure (T104, T344). */
export declare const EXTERNAL_TAINT_MS = 3600000;
/** Owner-signed delegation to ONE live session: `sub` is that session's in-memory key, so nothing else on the
 *  host (even a process using the same agent name) can use it. */
export interface Grant {
    v: 2;
    id: string;
    iss: string;
    sub: string;
    agent: string;
    host: string;
    caps: string[];
    iat: string;
    exp: string;
    nonce: string;
    sig: string;
}
/** Either a master session acting under an owner grant, or the owner signing one message directly (passphrase on a TTY). */
export type Authority = {
    grant: Grant;
    session_sig: string;
    owner_sig?: undefined;
    owner_fp?: undefined;
} | {
    owner_sig: string;
    owner_fp: string;
    grant?: undefined;
    session_sig?: undefined;
};
/** The wire envelope version this build signs and accepts (`v` of every envelope). */
export declare const ENVELOPE_VERSION = 3;
export interface Envelope {
    v: typeof ENVELOPE_VERSION;
    id: string;
    ts: string;
    from: string;
    to: string[];
    thread: string;
    reply_to: string | null;
    kind: Kind;
    subject: string;
    body: string;
    needs_reply: boolean;
    refs: string[];
    meta: Meta;
    authority: Authority | null;
    enc: EncBody | null;
    sig?: {
        alg: "ed25519";
        host: string;
        key: string;
        value: string;
    };
    /** P1a: signed structured metadata (checkMetadata). Absent when unused, so older envelopes canonicalize unchanged.
     *  Covered by the host signature, but NOT sealed: relays can read it (only the body is encrypted). */
    metadata?: EnvelopeMetadata;
}
/** T894: the short project name of a project path or git origin key (`/x/agentmbx`, `github.com/o/agentmbx.git` → agentmbx). */
export declare function projectSlug(project: string | undefined): string | undefined;
/** T894: scope every task ref in a body. `project:T####` is qualified; `<known project> T####` is named; any other T#### is the sender's. */
export declare function taskScopes(body: string, ctx?: {
    project?: string;
    known?: readonly string[];
    searchTask?: string;
}): TaskScope[];
/** T951: a message's task hints, never thread state or authority. Older peers can sign
 * arbitrary strings in task_refs. Only the bounded CLEO ID vocabulary may reach a wake. */
export declare function taskHintFields(refs: unknown): {
    task_refs?: string[];
};
export declare function taskRefSuffix(refs: unknown): string;
export declare function parseMeta(body: string, ctx?: {
    project?: string;
    known?: readonly string[];
}): Meta;
export interface Draft {
    from: string;
    to: string[];
    subject: string;
    body: string;
    kind?: Kind;
    thread?: string;
    reply_to?: string | null;
    needs_reply?: boolean;
    refs?: string[];
    origin?: "agent" | "external";
    hop?: number;
    /** With origin external: the root exposure this sender inherited (T344). Absent: the sender declares the content external now. */
    external_since?: string;
    /** the sender's project root (canonical path), so receivers can tell which project a message is about */
    project?: string;
    /** the project's normalized git origin (registry.projectKey), so paired hosts match it to their own folder (T219) */
    project_key?: string;
    unverifiedSender?: boolean;
    /** T894: project names this host knows, so `<name> T####` in the body scopes that ref to the named project */
    known_projects?: readonly string[];
    /** T583: mention every resolved named recipient in the signed meta, so message and reply mail wakes them. */
    urgent?: boolean;
    /** T582: the sub-agent this mailbox is fronting. A name such as agent-6, not an address. */
    onBehalfOf?: string;
    /** P1a: signed structured metadata (checkMetadata), e.g. a CostFooterMetadata. */
    metadata?: EnvelopeMetadata;
}
/** T582: the signed label is a mailbox name. An address, a blank, or anything else is refused. */
export declare function onBehalfOfLabel(raw: string): string;
export declare function buildEnvelope(d: Draft, now?: Date): Envelope;
/** The exact bytes the host key signs for an envelope (for external signers, e.g. a KMS or a Nexus-held key). */
export declare const envelopeSigningPayload: (e: Envelope) => string;
/** Attach a host signature made elsewhere over envelopeSigningPayload(e). */
export declare const withHostSig: (e: Envelope, host: string, hostPub: string, value: string) => Envelope;
export declare function signEnvelope(e: Envelope, host: string, hostPub: string, hostPriv: string): Envelope;
/** Seal the body for one recipient host's enc key and host-sign the wire form (T028). Local copies stay plaintext (D001). */
export declare function sealEnvelope(e: Envelope, recipientEncPub: string, host: string, hostPub: string, hostPriv: string): Envelope;
export declare function verifyEnvelope(e: Envelope, hostPub: string): boolean;
export declare const oneLine: (s: string) => string;
/** T649: input subjects up to this many code points are accepted (and truncated); beyond it is abuse, not a long subject. */
export declare const MAX_SUBJECT_INPUT = 1000;
/** The one-line subject a sender's text becomes: at most MAX_SUBJECT characters, cut at a grapheme boundary (an emoji or a
 *  combined sequence is never split) to 199 plus "…". The result fits the receive check in both code points and UTF-16 units,
 *  so a paired host never rejects it. `from` is the input's length in code points. */
export declare function fitSubject(raw: string): {
    subject: string;
    truncated: boolean;
    from: number;
    warning: string | null;
};
export declare function checkShape(x: unknown): string | null;
/** What reading one message exposes the reader to (T344): the root exposure time it inherits, or null for agent content. */
export interface ExternalExposure {
    how: "declared" | "inherited" | "legacy" | "malformed";
    root: number;
}
/**
 * The root exposure a reader takes from one message read at `now`. First-hand outside content exposes the reader now:
 * declared external by its sender, a malformed envelope whose provenance is unknown, or external mail from before T344
 * (no `external_since`), which may be declared content however old it is. Inherited taint keeps the sender's root
 * exposure, so agents answering each other never extend a taint past root + EXTERNAL_TAINT_MS. A root later than `now`
 * (a skewed clock or a bad sender) counts as `now`: never longer than one first-hand read. A reader keeps the latest root
 * of everything it read.
 */
export declare function externalExposure(e: unknown, now: number): ExternalExposure | null;
/** Immutable outside source; the signed first-hand message binds its exact plaintext and root time. */
export interface ContentRoot {
    message_id: string;
    from: string;
    content_sha256: string;
    since: string;
}
/** Optional signed metadata, read in observation mode only until fresh v2 owner opt-in is implemented. */
export interface ContentProvenance {
    v: 2;
    kind: "agent" | "firsthand-outside" | "derived-outside" | "unknown";
    content_sha256: string;
    roots: ContentRoot[];
    parents: string[];
}
/** Missing or invalid evidence is unknown, never clean or an authorization result. */
export interface ContentProvenanceRead {
    kind: ContentProvenance["kind"];
    roots: ContentRoot[];
    parents: string[];
    reason: string | null;
}
/** Daemon-owned lookups: keys must come from the pinned host directory, not the envelope. */
export interface ProvenanceSources {
    publicKey(host: string): string | undefined;
    message(id: string): unknown;
}
/** Root and parent reference lists are bounded independently; neither may discard excess references. */
export declare const MAX_CONTENT_ROOTS = 64;
/** Validate a persisted/wire root's shape, not its source authenticity (readContentProvenance does that). */
export declare function validContentRoot(x: unknown, now: number): x is ContentRoot;
/**
 * Verify signed body, exact parent/root union and first-hand source membership without changing v1 policy.
 * Old envelopes and unknown versions remain unknown here; their existing origin/expiry readers are untouched.
 * Sealed messages must be opened first: the signed digest also detects substituted local plaintext.
 * `signedHere` (T1060): `input` is the envelope the caller itself just signed, so that one signature is not checked again; its
 * parents' signatures always are.
 */
export declare function readContentProvenance(input: unknown, sources: ProvenanceSources, now?: number, signedHere?: boolean): ContentProvenanceRead;
/** Build signed metadata from daemon-selected inputs, never from caller-supplied root bytes. No authority is granted. */
export declare function createContentProvenance(e: Envelope, inputIds: string[], sources: ProvenanceSources, declared?: "agent" | "firsthand-outside" | "derived-outside", unknownInputs?: boolean): {
    record: ContentProvenance;
    warnings: string[];
};
export declare const CAPS: readonly ["task.assign", "decision", "broadcast", "alert"];
export declare const MAX_GRANT_HOURS: number;
/** The exact bytes the owner key signs for a grant (what ownerSignCanonical is given). */
export declare const grantPayload: (g: Omit<Grant, "sig">) => string;
/** An unsigned grant; sign `grantPayload(g)` with the owner key (ownerSignCanonical) and add it as `sig`. */
export declare function buildGrant(ownerPub: string, sessionPub: string, agent: string, host: string, caps: string[], hours?: number, now?: Date): Omit<Grant, "sig">;
export declare function makeGrant(ownerPub: string, ownerPriv: string, sessionPub: string, agent: string, host: string, caps: string[], hours?: number, now?: Date): Grant;
/** Step 1 of an owner-signed envelope: `payload` is the exact bytes the owner key signs (via ownerSignCanonical). */
export declare function ownerSignRequest(e: Envelope, ownerPub: string): {
    envelope: Envelope;
    payload: string;
};
/** Step 2: attach the owner signature over `ownerSignRequest(...).payload`. */
export declare const withOwnerSig: (e: Envelope, sig: string) => Envelope;
/** The owner signs one envelope directly with an unlocked owner key (tests; the CLI goes through ownerSignCanonical). */
export declare function ownerSign(e: Envelope, ownerPub: string, ownerPriv: string): Envelope;
/** Called by the master session's MCP server, which holds the session private key in memory only. */
export declare function attachAuthority(e: Envelope, grant: Grant, sessionPriv: string): Envelope;
/** Which caps does this envelope need for its authority to count? */
export declare function capsNeeded(e: Envelope): string[];
export type AuthorityCheck = {
    ok: true;
    caps: string[];
    grant_id: string;
    session: string;
} | {
    ok: false;
    reason: string;
};
/** Verify owner authority on an envelope. `ownerPub` is the owner key pinned for the sending host. */
export declare function checkAuthority(e: Envelope, ownerPub: string | null, revoked: Set<string>, now?: Date): AuthorityCheck;
export declare const bodyHash: (e: Envelope) => string;
