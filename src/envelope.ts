// The signed message envelope, owner grants, and the body metadata parser.
import { canonical, fingerprint, nonce, sha256, signData, ulid, verifyData } from "./crypto.ts";
import { checkEnc, sealBody, type EncBody } from "./body-encryption.ts";

export const KINDS = ["message", "request", "reply", "status", "decision", "alert", "task"] as const;
export type Kind = (typeof KINDS)[number];
export const MAX_BODY = 256 * 1024;
// Saturating wire counter: this value means at least this many relay steps.
export const MAX_RELAY_DEPTH = 1000;
// Per-envelope caps for input from the network (T029). The senders' own limits are tighter (MCP: 20 recipients, 20 refs).
export const MAX_SUBJECT = 200, MAX_RECIPIENTS = 100, MAX_REFS = 100, MAX_FIELD = 300, MAX_REF = 2048;
/** A sealed body on the wire: base64 of the MAX_BODY plaintext plus the 16-byte AEAD tag. */
export const MAX_SEALED_BODY = 4 * Math.ceil((MAX_BODY + 16) / 3);
export const NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

/** `origin`: where the content came from (external = a web page, issue, PR comment, email relayed by an agent);
 *  `hop`: agent-to-agent relay depth, saturated at MAX_RELAY_DEPTH. Both are signed with the envelope.
 *  On external mail (T344), `external_since` is the ROOT exposure time (ISO) and `external_source` says whether the sender
 *  declared the content external itself ("declared", root = its send time) or only inherited the taint of outside
 *  content it read earlier ("inherited", root = when that first-hand content was read). */
/** T894: the project a task ref belongs to. qualified = written project:T####; named = a known project name right before it;
 *  sender = a bare T#### is scoped to the sender's project (project absent when the sender named none). */
export interface TaskScope { ref: string; project?: string; via: "qualified" | "named" | "sender" }
export interface Meta { mentions: string[]; directives: string[]; tags: string[]; task_refs: string[]; task_scopes?: TaskScope[]; origin?: "agent" | "external"; hop?: number; project?: string; project_key?: string; local_names?: string[]; sender_verification?: SenderVerification; external_since?: string; external_source?: "declared" | "inherited"; provenance?: ContentProvenance; on_behalf_of?: string }

/** How the sending host vouches for the claimed sender (R9). "leased": a local identity lease held on the sending host.
 *  "unverified": no lease. "cloud-delegated": a Cleo Nexus cloud identity (<label>@nexus-<org>) sent through Nexus under a
 *  host grant. Receivers treat cloud-delegated exactly like "unverified" for authority and wake purposes: it is never the
 *  same owner and never stands in for a lease; only an explicit owner policy, wake policy or signed grant admits it (D5/R9). */
export const SENDER_VERIFICATIONS = ["unverified", "leased", "cloud-delegated"] as const;
export type SenderVerification = (typeof SENDER_VERIFICATIONS)[number];

/** P1a: optional signed, size-capped structured metadata on the envelope (cost footer, trace id). Plain JSON only. */
export type EnvelopeMetadata = Record<string, unknown>;
export const MAX_METADATA_BYTES = 4096, MAX_METADATA_DEPTH = 4, MAX_METADATA_KEYS = 64;
/** The standard cost footer cloud workers attach as metadata (every field optional; extra keys are allowed). */
export interface CostFooterMetadata {
  runtime?: string; model?: string; sandbox_hours?: number; input_tokens?: number; output_tokens?: number;
  cached_tokens?: number; wall_sec?: number; cost_usd?: number; trace_id?: string;
  [key: string]: unknown;
}

/** Null when x is valid envelope metadata: a plain JSON object (not null or an array) of JSON-safe values only (string, finite
 *  number, boolean, null, arrays, plain objects), nesting depth <= MAX_METADATA_DEPTH (the top object is depth 1), at most
 *  MAX_METADATA_KEYS keys in total across every nested object, and canonical JSON of at most MAX_METADATA_BYTES UTF-8 bytes. */
export function checkMetadata(x: unknown): string | null {
  const plain = (v: unknown): v is Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };
  if (!plain(x)) return "bad metadata: must be a plain JSON object";
  let keys = 0;
  const walk = (v: unknown, depth: number): string | null => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return null;
    if (typeof v === "number") return Number.isFinite(v) ? null : "bad metadata: non-finite number";
    if (Array.isArray(v)) {
      if (depth > MAX_METADATA_DEPTH) return "bad metadata: nested deeper than " + MAX_METADATA_DEPTH;
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) return "bad metadata: sparse array";
        const bad = walk(v[i], depth + 1); if (bad) return bad;
      }
      return null;
    }
    if (plain(v)) {
      if (depth > MAX_METADATA_DEPTH) return "bad metadata: nested deeper than " + MAX_METADATA_DEPTH;
      if (Object.getOwnPropertySymbols(v).length) return "bad metadata: symbol keys";
      for (const k of Object.keys(v)) {
        if (++keys > MAX_METADATA_KEYS) return "bad metadata: more than " + MAX_METADATA_KEYS + " keys";
        if (k === "__proto__") return "bad metadata: reserved key";
        const bad = walk(v[k], depth + 1); if (bad) return bad;
      }
      return null;
    }
    return "bad metadata: values must be JSON (no functions, undefined, bigint or symbols)";
  };
  const bad = walk(x, 1);
  if (bad) return bad;
  let bytes: number;
  try { bytes = Buffer.byteLength(canonical(x)); } catch { return "bad metadata: not canonical JSON"; }
  if (bytes > MAX_METADATA_BYTES) return "bad metadata: over " + MAX_METADATA_BYTES + " bytes";
  return null;
}

/** How long outside content a session read keeps that session's own sends external, counted from the root exposure (T104, T344). */
export const EXTERNAL_TAINT_MS = 3_600_000;
/** Instants as `Date.prototype.toISOString` writes them (years 0000-9999). */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** Owner-signed delegation to ONE live session: `sub` is that session's in-memory key, so nothing else on the
 *  host (even a process using the same agent name) can use it. */
export interface Grant {
  v: 2; id: string; iss: string /* owner key fingerprint */; sub: string /* "session:" + base64 session pubkey */;
  agent: string; host: string; caps: string[]; iat: string; exp: string; nonce: string; sig: string;
}
/** Either a master session acting under an owner grant, or the owner signing one message directly (passphrase on a TTY). */
export type Authority = { grant: Grant; session_sig: string; owner_sig?: undefined; owner_fp?: undefined } | { owner_sig: string; owner_fp: string; grant?: undefined; session_sig?: undefined };

/** The wire envelope version this build signs and accepts (`v` of every envelope). */
export const ENVELOPE_VERSION = 3;
export interface Envelope {
  v: typeof ENVELOPE_VERSION; id: string; ts: string; from: string; to: string[]; thread: string; reply_to: string | null;
  kind: Kind; subject: string; body: string; needs_reply: boolean; refs: string[]; meta: Meta;
  authority: Authority | null; enc: EncBody | null;
  sig?: { alg: "ed25519"; host: string; key: string; value: string };
  /** P1a: signed structured metadata (checkMetadata). Absent when unused, so older envelopes canonicalize unchanged.
   *  Covered by the host signature, but NOT sealed: relays can read it (only the body is encrypted). */
  metadata?: EnvelopeMetadata;
}

/** T894: the short project name of a project path or git origin key (`/x/agentmbx`, `github.com/o/agentmbx.git` → agentmbx). */
export function projectSlug(project: string | undefined): string | undefined {
  const last = project?.replace(/\.git$/i, "").split(/[\\/:]/).filter(Boolean).pop()?.toLowerCase();
  return last && TASK_PROJECT.test(last) ? last : undefined;
}
const TASK_PROJECT = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const TASK_SCOPES_MAX = 100;

/** T894: scope every task ref in a body. `project:T####` is qualified; `<known project> T####` is named; any other T#### is the sender's. */
export function taskScopes(body: string, ctx: { project?: string; known?: readonly string[]; searchTask?: string } = {}): TaskScope[] {
  const sender = projectSlug(ctx.project), known = new Set((ctx.known ?? []).map((k) => k.toLowerCase()));
  const out: TaskScope[] = [], seen = new Set<string>();
  // A lookup can request a specific ID outside the signed envelope's 2-6 digit vocabulary.
  // Leave the wire format and the 100-scope bound unchanged when constructing envelopes.
  const pattern = ctx.searchTask ? /\b(T\d{1,10})\b/g : /\b(T\d{2,6})\b/g;
  for (const m of body.matchAll(pattern)) {
    if (ctx.searchTask && m[1] !== ctx.searchTask) continue;
    const before = body.slice(Math.max(0, m.index - 64), m.index);
    const q = /(?:^|[^\w./-])([a-z0-9][a-z0-9._-]{0,62}):$/i.exec(before)?.[1]?.toLowerCase();
    const n = q ? undefined : /(?:^|[^\w./-])([a-z0-9][a-z0-9._-]{0,62})\s+$/i.exec(before)?.[1]?.toLowerCase();
    const scope: TaskScope = q ? { ref: m[1], project: q, via: "qualified" } : n && known.has(n) ? { ref: m[1], project: n, via: "named" }
      : { ref: m[1], ...(sender ? { project: sender } : {}), via: "sender" };
    const key = `${scope.project ?? ""}:${scope.ref}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push(scope);
    if (out.length >= TASK_SCOPES_MAX) break;
  }
  return out;
}

/** T951: a message's task hints, never thread state or authority. Older peers can sign
 * arbitrary strings in task_refs. Only the bounded CLEO ID vocabulary may reach a wake. */
export function taskHintFields(refs: unknown): { task_refs?: string[] } {
  if (!Array.isArray(refs)) return {};
  const ids: string[] = [];
  for (const ref of refs.slice(0, 20)) {
    if (typeof ref === "string" && /^T[0-9]{2,6}$/.test(ref) && !ids.includes(ref)) ids.push(ref);
    if (ids.length === 3) break;
  }
  return ids.length ? { task_refs: ids } : {};
}

export function taskRefSuffix(refs: unknown): string {
  const { task_refs } = taskHintFields(refs);
  return task_refs ? ` [${task_refs.join(",")}]` : "";
}

export function parseMeta(body: string, ctx: { project?: string; known?: readonly string[] } = {}): Meta {
  const uniq = (xs: string[]) => [...new Set(xs)];
  const all = (re: RegExp) => uniq([...body.matchAll(re)].map((m) => m[1]));
  const task_refs = all(/\b(T\d{2,6})\b/g);
  return {
    mentions: all(/(?:^|[\s(])@([a-z0-9][a-z0-9-]{1,39}(?:@[a-z0-9-]+)?)/gi).map((s) => s.toLowerCase()),
    directives: all(/(?:^|\s)\/(claim|done|blocked|approve|decision|checkin)\b/g),
    tags: all(/(?:^|\s)#([a-z][\w-]{1,40})/gi).map((s) => s.toLowerCase()),
    task_refs,
    ...(task_refs.length ? { task_scopes: taskScopes(body, ctx) } : {}),
  };
}

export interface Draft {
  from: string; to: string[]; subject: string; body: string; kind?: Kind; thread?: string;
  reply_to?: string | null; needs_reply?: boolean; refs?: string[]; origin?: "agent" | "external"; hop?: number;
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
export function onBehalfOfLabel(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!NAME_RE.test(s)) throw new Error("on_behalf_of must be a name like agent-6, not an address");
  return s;
}

export function buildEnvelope(d: Draft, now = new Date()): Envelope {
  if (!d.subject.trim()) throw new Error("subject is required");
  if (Buffer.byteLength(d.body) > MAX_BODY) throw new Error(`body is over ${MAX_BODY / 1024} KB; put large content in refs`);
  if (!d.to.length) throw new Error("at least one recipient is required");
  if (d.metadata !== undefined) { const bad = checkMetadata(d.metadata); if (bad) throw new Error(bad); }
  const id = ulid(now.getTime());
  return {
    v: ENVELOPE_VERSION, id, ts: now.toISOString(), from: d.from, to: d.to, thread: d.thread ?? id, reply_to: d.reply_to ?? null,
    kind: d.kind ?? "message", subject: fitSubject(d.subject).subject, body: d.body, needs_reply: d.needs_reply ?? false,
    refs: d.refs ?? [], meta: { ...parseMeta(d.body, { project: d.project_key ?? d.project, known: d.known_projects }), ...(d.unverifiedSender ? { sender_verification: "unverified" as const } : {}), ...(d.origin === "external" ? { origin: "external" as const, external_since: d.external_since ?? now.toISOString(), external_source: d.external_since ? "inherited" as const : "declared" as const } : {}), ...(d.hop ? { hop: d.hop } : {}), ...(d.project ? { project: d.project.slice(0, 300) } : {}), ...(d.project_key ? { project_key: d.project_key.slice(0, 300) } : {}), ...(d.onBehalfOf ? { on_behalf_of: onBehalfOfLabel(d.onBehalfOf) } : {}) },
    authority: null, enc: null, ...(d.metadata !== undefined ? { metadata: structuredClone(d.metadata) } : {}),
  };
}

// The signed payload: everything except `sig`, with `body` REPLACED by the ciphertext when `enc` is
// present. The signature therefore commits to the exact ciphertext (swap attacks between two sealed
// envelopes from one sender fail), while the `body` field itself may carry either the ciphertext on the
// wire or the decrypted plaintext in local storage — both forms verify identically. Plaintext envelopes
// (enc: null) canonicalize exactly as before this substitution existed.
const unsigned = (e: Envelope) => { const { sig: _s, body, ...rest } = e; return canonical({ ...rest, body: rest.enc ? rest.enc.body : body }); };
/** The exact bytes the host key signs for an envelope (for external signers, e.g. a KMS or a Nexus-held key). */
export const envelopeSigningPayload = (e: Envelope): string => unsigned(e);
/** Attach a host signature made elsewhere over envelopeSigningPayload(e). */
export const withHostSig = (e: Envelope, host: string, hostPub: string, value: string): Envelope => ({ ...e, sig: { alg: "ed25519", host, key: fingerprint(hostPub), value } });

export function signEnvelope(e: Envelope, host: string, hostPub: string, hostPriv: string): Envelope {
  return { ...e, sig: { alg: "ed25519", host, key: fingerprint(hostPub), value: signData(hostPriv, unsigned(e)) } };
}

/** Seal the body for one recipient host's enc key and host-sign the wire form (T028). Local copies stay plaintext (D001). */
export function sealEnvelope(e: Envelope, recipientEncPub: string, host: string, hostPub: string, hostPriv: string): Envelope {
  const sealed = sealBody(e.body, recipientEncPub, e.id);
  return signEnvelope({ ...e, enc: sealed, body: sealed.body }, host, hostPub, hostPriv);
}

export function verifyEnvelope(e: Envelope, hostPub: string): boolean {
  return !!e.sig && e.sig.alg === "ed25519" && e.sig.key === fingerprint(hostPub) && verifyData(hostPub, unsigned(e), e.sig.value);
}

/** Structural validation of anything that claims to be an envelope (input from the network or the store). */
/** Line breaks and other control characters, which could make sender text look like AgentMBX header lines (T196, F8). */
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
export const oneLine = (s: string) => s.replace(new RegExp(CONTROL.source, "g"), " ");

/** T649: input subjects up to this many code points are accepted (and truncated); beyond it is abuse, not a long subject. */
export const MAX_SUBJECT_INPUT = 1000;
/** The one-line subject a sender's text becomes: at most MAX_SUBJECT characters, cut at a grapheme boundary (an emoji or a
 *  combined sequence is never split) to 199 plus "…". The result fits the receive check in both code points and UTF-16 units,
 *  so a paired host never rejects it. `from` is the input's length in code points. */
export function fitSubject(raw: string): { subject: string; truncated: boolean; from: number; warning: string | null } {
  const s = oneLine(raw);
  const from = [...s].length;
  if (from <= MAX_SUBJECT && s.length <= MAX_SUBJECT) return { subject: s, truncated: false, from, warning: null };
  let out = "", points = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)) {
    // UTF-16 units are never fewer than code points, so this one bound keeps both within 199 before the "…".
    if (out.length + segment.length > MAX_SUBJECT - 1) break;
    out += segment; points += [...segment].length;
  }
  const subject = out + "…";
  return { subject, truncated: true, from, warning: `subject truncated from ${from} to ${points + 1} characters` };
}

export function checkShape(x: unknown): string | null {
  const e = x as Envelope;
  if (!e || typeof e !== "object") return "not an object";
  if (e.v !== ENVELOPE_VERSION) return "unsupported version";
  if (typeof e.id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(e.id)) return "bad id";
  if (typeof e.from !== "string" || !e.from.includes("@")) return "bad from";
  if (e.from.length > MAX_FIELD) return `from over ${MAX_FIELD} characters`;
  if (!Array.isArray(e.to) || !e.to.length || e.to.some((t) => typeof t !== "string")) return "bad to";
  if (e.to.length > MAX_RECIPIENTS) return `more than ${MAX_RECIPIENTS} recipients`;
  if (e.to.some((t) => t.length > MAX_FIELD)) return `recipient over ${MAX_FIELD} characters`;
  if (!KINDS.includes(e.kind)) return "bad kind";
  if (e.enc === undefined) return "bad enc";
  if (typeof e.body !== "string") return "bad body";
  const maxBody = e.enc === null ? MAX_BODY : MAX_SEALED_BODY; // wire form of a sealed body is its base64 ciphertext
  if (Buffer.byteLength(e.body) > maxBody) return `body over ${maxBody} bytes`;
  if (typeof e.subject !== "string") return "bad subject";
  if (e.subject.length > MAX_SUBJECT) return `subject over ${MAX_SUBJECT} characters`;
  if (CONTROL.test(e.subject)) return "subject contains control characters"; // T196 (F8): no fake header lines
  if (typeof e.ts !== "string" || Number.isNaN(Date.parse(e.ts))) return "bad ts";
  if (typeof e.thread !== "string" || e.thread.length > MAX_FIELD) return "bad thread";
  if (e.reply_to !== null && (typeof e.reply_to !== "string" || e.reply_to.length > MAX_FIELD)) return "bad reply_to";
  if (typeof e.needs_reply !== "boolean") return "bad needs_reply";
  if (!Array.isArray(e.refs) || e.refs.some(value => typeof value !== "string")) return "bad refs";
  if (e.refs.length > MAX_REFS || e.refs.some((r) => r.length > MAX_REF)) return `more than ${MAX_REFS} refs or a ref over ${MAX_REF} characters`;
  if (e.enc !== null) { // sealed envelopes still get the authority/meta checks below
    const bad = checkEnc(e.enc); if (bad) return bad;
    if (e.enc.body.length > MAX_SEALED_BODY) return `sealed body over ${MAX_SEALED_BODY} bytes`;
  }
  const a = e.authority;
  if (a !== null) {
    if (!a || typeof a !== "object" || Array.isArray(a)) return "bad authority";
    if (a.owner_sig !== undefined) {
      if (typeof a.owner_sig !== "string" || typeof a.owner_fp !== "string" || a.grant !== undefined || a.session_sig !== undefined)
        return "bad owner authority";
    } else {
      const g = a.grant;
      if (!g || typeof g !== "object" || Array.isArray(g) || g.v !== 2 || typeof a.session_sig !== "string" || a.owner_fp !== undefined)
        return "bad grant authority";
      for (const field of ["id", "iss", "sub", "agent", "host", "iat", "exp", "nonce", "sig"] as const)
        if (typeof g[field] !== "string") return `bad grant.${field}`;
      if (!Array.isArray(g.caps) || g.caps.some(value => typeof value !== "string")) return "bad grant.caps";
    }
  }
  const m = e.meta;
  if (!m || typeof m !== "object" || Array.isArray(m)) return "bad meta";
  for (const field of ["mentions", "directives", "tags", "task_refs"] as const) {
    if (!Array.isArray(m[field]) || m[field].some(value => typeof value !== "string")) return `bad meta.${field}`;
  }
  if (m.task_scopes !== undefined && (!Array.isArray(m.task_scopes) || m.task_scopes.length > TASK_SCOPES_MAX || m.task_scopes.some((t: unknown) => {
    const x = t as Partial<TaskScope> | null;
    return !x || typeof x !== "object" || typeof x.ref !== "string" || !/^T\d{2,6}$/.test(x.ref) || !["qualified", "named", "sender"].includes(x.via as string)
      || (x.project !== undefined && (typeof x.project !== "string" || !TASK_PROJECT.test(x.project)));
  }))) return "bad meta.task_scopes";
  if (m?.sender_verification !== undefined && !(SENDER_VERIFICATIONS as readonly unknown[]).includes(m.sender_verification)) return "bad sender verification";
  if (m?.hop !== undefined && !(Number.isInteger(m.hop) && m.hop >= 0 && m.hop <= MAX_RELAY_DEPTH)) return "bad hop";
  if (m?.origin !== undefined && m.origin !== "agent" && m.origin !== "external") return "bad origin";
  // T344: the root exposure time of external mail. A future value is well-formed here and counts as the reader's now.
  if (m?.external_since !== undefined && (m.origin !== "external" || typeof m.external_since !== "string" || !ISO_INSTANT.test(m.external_since)
    || !Number.isFinite(Date.parse(m.external_since)))) return "bad external_since";
  if (m?.external_source !== undefined && (m.external_since === undefined || (m.external_source !== "declared" && m.external_source !== "inherited"))) return "bad external_source";
  if (m?.project !== undefined && (typeof m.project !== "string" || m.project.length > 300)) return "bad project";
  if (m?.project_key !== undefined && (typeof m.project_key !== "string" || m.project_key.length > 300)) return "bad project key";
  // bare `to` entries the sending host delivered to its own agents; receivers skip exactly these (S2 follow-up)
  if (m?.local_names !== undefined && (!Array.isArray(m.local_names) || m.local_names.length > 100 || m.local_names.some((n: unknown) => typeof n !== "string" || !NAME_RE.test(n)))) return "bad local names";
  if (m?.on_behalf_of !== undefined && (typeof m.on_behalf_of !== "string" || !NAME_RE.test(m.on_behalf_of))) return "bad on_behalf_of";
  if (e.metadata !== undefined) { const bad = checkMetadata(e.metadata); if (bad) return bad; }
  return null;
}

/** What reading one message exposes the reader to (T344): the root exposure time it inherits, or null for agent content. */
export interface ExternalExposure { how: "declared" | "inherited" | "legacy" | "malformed"; root: number }

/**
 * The root exposure a reader takes from one message read at `now`. First-hand outside content exposes the reader now:
 * declared external by its sender, a malformed envelope whose provenance is unknown, or external mail from before T344
 * (no `external_since`), which may be declared content however old it is. Inherited taint keeps the sender's root
 * exposure, so agents answering each other never extend a taint past root + EXTERNAL_TAINT_MS. A root later than `now`
 * (a skewed clock or a bad sender) counts as `now`: never longer than one first-hand read. A reader keeps the latest root
 * of everything it read.
 */
export function externalExposure(e: unknown, now: number): ExternalExposure | null {
  if (checkShape(e)) return { how: "malformed", root: now };
  const { meta: m } = e as Envelope;
  if (m.origin !== "external") return null;
  if (m.external_since === undefined) return { how: "legacy", root: now };
  if (m.external_source !== "inherited") return { how: "declared", root: now };
  return { how: "inherited", root: Math.min(Date.parse(m.external_since), now) };
}

/** Immutable outside source; the signed first-hand message binds its exact plaintext and root time. */
export interface ContentRoot { message_id: string; from: string; content_sha256: string; since: string }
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
export interface ProvenanceSources { publicKey(host: string): string | undefined; message(id: string): unknown }
/** Root and parent reference lists are bounded independently; neither may discard excess references. */
export const MAX_CONTENT_ROOTS = 64;
const MESSAGE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const exactKeys = (x: object, keys: string[]) => Object.keys(x).sort().join(",") === keys.sort().join(",");
const instant = (s: unknown, now: number): s is string => typeof s === "string" && ISO_INSTANT.test(s)
  && Number.isSafeInteger(Date.parse(s)) && Date.parse(s) >= 0 && Date.parse(s) <= now && new Date(s).toISOString() === s;

/** Validate a persisted/wire root's shape, not its source authenticity (readContentProvenance does that). */
export function validContentRoot(x: unknown, now: number): x is ContentRoot {
  if (!x || typeof x !== "object" || Array.isArray(x) || !exactKeys(x, ["message_id", "from", "content_sha256", "since"])) return false;
  const r = x as ContentRoot;
  return typeof r.message_id === "string" && MESSAGE_ID.test(r.message_id) && typeof r.from === "string"
    && r.from.length <= MAX_FIELD && !CONTROL.test(r.from) && /^[^\s@]+@[^\s@]+$/.test(r.from)
    && typeof r.content_sha256 === "string" && DIGEST.test(r.content_sha256) && instant(r.since, now);
}

/**
 * Verify signed body, exact parent/root union and first-hand source membership without changing v1 policy.
 * Old envelopes and unknown versions remain unknown here; their existing origin/expiry readers are untouched.
 * Sealed messages must be opened first: the signed digest also detects substituted local plaintext.
 * `signedHere` (T1060): `input` is the envelope the caller itself just signed, so that one signature is not checked again; its
 * parents' signatures always are.
 */
export function readContentProvenance(input: unknown, sources: ProvenanceSources, now = Date.now(), signedHere = false): ContentProvenanceRead {
  const unknown = (reason: string): ContentProvenanceRead => ({ kind: "unknown", roots: [], parents: [], reason });
  const cache = new Map<string, { bytes: string; result: ContentProvenanceRead }>(), visiting = new Set<string>();
  let remaining = 1024; // Bound hostile ancestry walks; ordinary 100-hop relays retain their roots.
  const read = (value: unknown): ContentProvenanceRead => {
    if (--remaining < 0) return unknown("ancestry overflow");
    if (checkShape(value)) return unknown("malformed envelope");
    const e = value as Envelope;
    if (CONTROL.test(e.from) || !/^[^\s@]+@[^\s@]+$/.test(e.from)) return unknown("invalid sender");
    const host = e.from.split("@")[1], key = sources.publicKey(host);
    if (!key || e.sig?.host !== host || !(signedHere && value === input) && !verifyEnvelope(e, key)) return unknown("unverified envelope");
    if (!instant(e.ts, now)) return unknown("invalid message time");
    const p = e.meta.provenance;
    if (!p || typeof p !== "object" || Array.isArray(p) || p.v !== 2) return unknown("missing or unsupported provenance");
    if (!exactKeys(p, ["v", "kind", "content_sha256", "roots", "parents"]) || !["agent", "firsthand-outside", "derived-outside", "unknown"].includes(p.kind)
      || p.content_sha256 !== sha256(e.body) || !Array.isArray(p.roots) || !Array.isArray(p.parents)) return unknown("invalid provenance or body digest");
    if (p.roots.length > MAX_CONTENT_ROOTS || p.parents.length > MAX_CONTENT_ROOTS) return unknown("reference overflow");
    if (p.roots.some(r => !validContentRoot(r, Date.parse(e.ts))) || new Set(p.roots.map(r => r.message_id)).size !== p.roots.length
      || p.parents.some(id => typeof id !== "string" || !MESSAGE_ID.test(id)) || new Set(p.parents).size !== p.parents.length) return unknown("invalid root or parent reference");
    if (p.kind === "unknown") return unknown("declared unknown");
    if (visiting.has(e.id)) return unknown("cyclic parents");
    if (p.kind === "firsthand-outside") {
      if (p.parents.length || p.roots.length !== 1 || canonical(p.roots[0]) !== canonical({ message_id: e.id, from: e.from, content_sha256: p.content_sha256, since: e.ts }))
        return unknown("first-hand source mismatch");
    } else {
      visiting.add(e.id);
      const inherited = new Map<string, ContentRoot>();
      for (const id of p.parents) {
        const parent = sources.message(id);
        if (checkShape(parent) || (parent as Envelope).id !== id || Date.parse((parent as Envelope).ts) > Date.parse(e.ts)) return unknown("missing or mismatched parent");
        const bytes = canonical(parent), cached = cache.get(id);
        if (cached && cached.bytes !== bytes) return unknown("contradictory parent bytes");
        const result = cached?.result ?? read(parent);
        if (!cached) cache.set(id, { bytes, result });
        if (result.kind === "unknown") return unknown(`unknown parent: ${result.reason}`);
        for (const r of result.roots) {
          const old = inherited.get(r.message_id);
          if (old && canonical(old) !== canonical(r)) return unknown("contradictory roots");
          inherited.set(r.message_id, r);
          if (inherited.size > MAX_CONTENT_ROOTS) return unknown("root union overflow");
        }
      }
      visiting.delete(e.id);
      if (p.roots.length !== inherited.size || p.roots.some(r => canonical(r) !== canonical(inherited.get(r.message_id)))) return unknown("parent root mismatch");
      if ((p.kind === "agent" && p.roots.length) || (p.kind === "derived-outside" && (!p.parents.length || !p.roots.length))) return unknown("payload kind mismatch");
    }
    return { kind: p.kind, roots: p.roots.map(r => ({ ...r })), parents: [...p.parents], reason: null };
  };
  try { return read(input); } catch { return unknown("unreadable provenance"); }
}

/** Build signed metadata from daemon-selected inputs, never from caller-supplied root bytes. No authority is granted. */
export function createContentProvenance(e: Envelope, inputIds: string[], sources: ProvenanceSources,
  declared?: "agent" | "firsthand-outside" | "derived-outside", unknownInputs = false): { record: ContentProvenance; warnings: string[] } {
  const record: ContentProvenance = { v: 2, kind: "unknown", content_sha256: sha256(e.body), roots: [], parents: [] }, warnings: string[] = [];
  const unknown = (reason: string) => ({ record, warnings: [...warnings, `payload provenance unknown: ${reason}`] });
  const now = Date.parse(e.ts);
  if (!instant(e.ts, now) || !Array.isArray(inputIds) || inputIds.length > MAX_CONTENT_ROOTS
    || inputIds.some(id => typeof id !== "string" || !MESSAGE_ID.test(id) || id === e.id)
    || new Set(inputIds).size !== inputIds.length) return unknown("invalid or overflowing inputs");
  record.parents = [...inputIds];
  if (unknownInputs) return unknown("incomplete daemon input context");
  const roots = new Map<string, ContentRoot>();
  for (const id of inputIds) {
    let parent: unknown;
    try { parent = sources.message(id); } catch { return unknown("unreadable input"); }
    if (checkShape(parent) || (parent as Envelope).id !== id || Date.parse((parent as Envelope).ts) > now) return unknown("missing or future input");
    const parsed = readContentProvenance(parent, sources, now);
    if (parsed.kind === "unknown") return unknown(`unverified input: ${parsed.reason}`);
    for (const root of parsed.roots) {
      const old = roots.get(root.message_id);
      if (old && canonical(old) !== canonical(root)) return unknown("contradictory input roots");
      roots.set(root.message_id, root);
      if (roots.size > MAX_CONTENT_ROOTS) return unknown("input root union overflow");
    }
  }
  if (declared === "firsthand-outside") {
    if (roots.size) return unknown("a new raw source cannot replace known outside inputs; reference it as a derived input");
    record.kind = "firsthand-outside"; record.parents = [];
    record.roots = [{ message_id: e.id, from: e.from, content_sha256: record.content_sha256, since: e.ts }];
    if (e.kind === "status") warnings.push("status was declared outside and stays outside; own test counts/status may use a separately observed agent context");
  } else if (roots.size) {
    record.kind = "derived-outside"; record.roots = [...roots.values()];
    if (declared === "agent") warnings.push("agent payload declaration overridden: daemon-known outside inputs retain their roots");
  } else if (declared === "derived-outside") return unknown("derived outside payload requires a known outside source");
  else record.kind = "agent";
  return { record, warnings };
}

// ---- owner grants ----------------------------------------------------------------------------
export const CAPS = ["task.assign", "decision", "broadcast", "alert"] as const;
export const MAX_GRANT_HOURS = 24 * 7;

/** The exact bytes the owner key signs for a grant (what ownerSignCanonical is given). */
export const grantPayload = (g: Omit<Grant, "sig">) => canonical(g);

/** An unsigned grant; sign `grantPayload(g)` with the owner key (ownerSignCanonical) and add it as `sig`. */
export function buildGrant(ownerPub: string, sessionPub: string, agent: string, host: string,
  caps: string[], hours = 12, now = new Date()): Omit<Grant, "sig"> {
  if (hours <= 0 || hours > MAX_GRANT_HOURS) throw new Error(`grant lifetime must be 1..${MAX_GRANT_HOURS} hours`);
  const bad = caps.filter((c) => !(CAPS as readonly string[]).includes(c));
  if (bad.length) throw new Error(`unknown caps: ${bad.join(", ")} (known: ${CAPS.join(", ")})`);
  return { v: 2 as const, id: ulid(now.getTime()), iss: fingerprint(ownerPub), sub: `session:${sessionPub}`, agent, host,
    caps: [...new Set(caps)].sort(), iat: now.toISOString(), exp: new Date(now.getTime() + hours * 3_600_000).toISOString(), nonce: nonce() };
}

export function makeGrant(ownerPub: string, ownerPriv: string, sessionPub: string, agent: string, host: string,
  caps: string[], hours = 12, now = new Date()): Grant {
  const g = buildGrant(ownerPub, sessionPub, agent, host, caps, hours, now);
  return { ...g, sig: signData(ownerPriv, grantPayload(g)) };
}

// Authority signatures commit to the pre-sealing form: transport sealing (T028) fills `enc` and swaps the
// body for ciphertext after signing, so verifiers pass the opened envelope and a filled `enc` reads as the
// `enc: null` it was signed with. Envelopes without the field keep canonicalizing without it.
const presealed = (rest: Omit<Envelope, "sig" | "authority">) => (rest.enc ? { ...rest, enc: null } : rest);
/** What the session key signs: the envelope without its host signature and without the session signature itself. */
const sessionPayload = (e: Envelope) => {
  const { sig: _s, authority, ...rest } = e;
  return canonical({ ...presealed(rest), authority: authority?.grant ? { grant: authority.grant } : null });
};
const ownerPayload = (e: Envelope) => {
  const { sig: _s, authority, ...rest } = e;
  return canonical({ ...presealed(rest), authority: { owner_fp: authority?.owner_fp ?? null } });
};

/** Step 1 of an owner-signed envelope: `payload` is the exact bytes the owner key signs (via ownerSignCanonical). */
export function ownerSignRequest(e: Envelope, ownerPub: string): { envelope: Envelope; payload: string } {
  const withFp: Envelope = { ...e, authority: { owner_sig: "", owner_fp: fingerprint(ownerPub) } };
  return { envelope: withFp, payload: ownerPayload(withFp) };
}
/** Step 2: attach the owner signature over `ownerSignRequest(...).payload`. */
export const withOwnerSig = (e: Envelope, sig: string): Envelope => ({ ...e, authority: { owner_sig: sig, owner_fp: e.authority!.owner_fp! } });

/** The owner signs one envelope directly with an unlocked owner key (tests; the CLI goes through ownerSignCanonical). */
export function ownerSign(e: Envelope, ownerPub: string, ownerPriv: string): Envelope {
  const r = ownerSignRequest(e, ownerPub);
  return withOwnerSig(r.envelope, signData(ownerPriv, r.payload));
}

/** Called by the master session's MCP server, which holds the session private key in memory only. */
export function attachAuthority(e: Envelope, grant: Grant, sessionPriv: string): Envelope {
  const withGrant: Envelope = { ...e, authority: { grant, session_sig: "" } };
  return { ...withGrant, authority: { grant, session_sig: signData(sessionPriv, sessionPayload(withGrant)) } };
}

/** Which caps does this envelope need for its authority to count? */
export function capsNeeded(e: Envelope): string[] {
  const need: string[] = [];
  if (e.kind === "task" || e.kind === "request") need.push("task.assign");
  else if (e.kind === "decision") need.push("decision");
  else if (e.kind === "alert") need.push("alert");
  else need.push(`kind:${e.kind}`); // status/message/reply never carry owner authority
  if (e.to.some((t) => t === "*" || t.startsWith("role:") || t.startsWith("task:"))) need.push("broadcast");
  return need;
}

export type AuthorityCheck = { ok: true; caps: string[]; grant_id: string; session: string } | { ok: false; reason: string };

/** Verify owner authority on an envelope. `ownerPub` is the owner key pinned for the sending host. */
export function checkAuthority(e: Envelope, ownerPub: string | null, revoked: Set<string>, now = new Date()): AuthorityCheck {
  const a = e.authority;
  if (!a) return { ok: false, reason: "no authority" };
  if (!ownerPub) return { ok: false, reason: "no owner key pinned for the sending host" };
  if (a.owner_sig !== undefined) {
    if (a.owner_fp !== fingerprint(ownerPub)) return { ok: false, reason: "signed by an owner key other than the one pinned for that host" };
    if (!verifyData(ownerPub, ownerPayload(e), a.owner_sig)) return { ok: false, reason: "owner signature invalid" };
    return { ok: true, caps: [...CAPS], grant_id: "direct", session: "signed by the owner" };
  }
  const { sig, ...rest } = a.grant;
  if (a.grant.v !== 2) return { ok: false, reason: "unsupported grant version" };
  if (a.grant.iss !== fingerprint(ownerPub)) return { ok: false, reason: "grant not issued by the pinned owner key" };
  if (!verifyData(ownerPub, grantPayload(rest), sig)) return { ok: false, reason: "grant signature invalid" };
  if (`${a.grant.agent}@${a.grant.host}` !== e.from) return { ok: false, reason: `grant is for ${a.grant.agent}@${a.grant.host}, not ${e.from}` };
  if (!a.grant.sub.startsWith("session:")) return { ok: false, reason: "grant subject is not a session key" };
  const sessionPub = a.grant.sub.slice(8);
  if (!verifyData(sessionPub, sessionPayload(e), a.session_sig)) return { ok: false, reason: "not sent by the granted session (session signature invalid)" };
  const issued = typeof a.grant.iat === "string" ? Date.parse(a.grant.iat) : NaN;
  const expires = typeof a.grant.exp === "string" ? Date.parse(a.grant.exp) : NaN;
  const at = now.getTime();
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || !Number.isFinite(at))
    return { ok: false, reason: "grant validity timestamps are invalid" };
  if (expires <= issued || expires - issued > MAX_GRANT_HOURS * 3_600_000)
    return { ok: false, reason: "grant lifetime is outside the allowed interval" };
  if (expires <= at) return { ok: false, reason: "grant expired" };
  if (revoked.has(a.grant.id)) return { ok: false, reason: "grant revoked" };
  const missing = capsNeeded(e).filter((c) => !a.grant.caps.includes(c));
  if (missing.length) return { ok: false, reason: `outside the grant's caps (needs ${missing.join(", ")})` };
  return { ok: true, caps: a.grant.caps, grant_id: a.grant.id, session: fingerprint(sessionPub) };
}

export const bodyHash = (e: Envelope) => sha256(e.body);
