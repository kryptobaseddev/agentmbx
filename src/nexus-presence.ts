// Cleo Nexus host presence (T827). When this host is linked to a Nexus host enrolment, the daemon posts its local
// mailboxes to POST /v1/host/presence so cleocode.dev lists them per project and per device. Contract: cleo-nexus
// docs/ops/host-enrolments.md ("Host request signature", "Host presence") and apps/api/src/mbx/host-presence.ts.
//
// Linking: CLEO enrols this host's existing Ed25519 key (agentmbx login --print-host-jwk, or nexus status --json) with
// its own Nexus session, then runs `agentmbx nexus link --enrolment <id> --api-url <url>`. The link file holds only the
// public enrolment id and the API URL. An unlinked host makes no network call at all.
//
// Requests are signed by the host key over the canonical message; the body is not signed (TLS protects it). A failed
// post backs off and never touches mail: presence is a separate timer with its own state in the kv table.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signData, type KeyPair } from "./crypto.ts";
import { appointedLeads, MAILBOX_ROLE_MAX, mailboxLifetime, type MailboxLifetime, type MbxNode } from "./node.ts";
import { nexusMailRefusal } from "./nexus-mail.ts";
import { admittedNexusSender, nexusHostName, removeNexusSender } from "./nexus-sender.ts";
import type { NexusDeps } from "./nexus-types.ts";
import { APPROVAL_MAX_TTL_MS } from "./owner-approval.ts";
import { isSlotName, notSlot } from "./project-slot.ts";
import { privatePath } from "./private-files.ts";
import { version } from "./version.ts";
import { tolerateBusy } from "./daemon-guard.ts";

export const NEXUS_LINK_FILE = "nexus.json";
export const PRESENCE_PATH = "/v1/host/presence";
/** The per-agent CLEO project ids. One constant, so the field can be renamed when cleo-nexus fixes its name. */
export const PROJECT_IDS_FIELD = "project_ids";
/** cleo-nexus T172: this host's AgentMBX version, shown on the Devices page. */
export const HOST_STATUS_FIELD = "agentmbx";
/** Nexus limits (host-presence.ts MAX_HOST_AGENTS, presence.ts NOTE_MAX / HARNESS_RE). */
export const MAX_AGENTS_PER_POST = 50;
/** cleo-nexus T197: at most 32 project ids per agent (an absent field means none). */
export const MAX_PROJECT_IDS = 32;
export const NOTE_MAX = 140;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HARNESS_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const ENROLMENT_RE = /^[0-9a-f-]{36}$/;
/** Timing: the doc's listener posts every 60 s with ttl 180, so one missed post does not flap an agent offline. */
export const HEARTBEAT_MS = 60_000;
export const TTL_SECONDS = 180;
/** A change is posted once it has held this long (and the daemon checks every CHECK_MS). */
export const DEBOUNCE_MS = 2_000;
export const CHECK_MS = 5_000;
const BACKOFF_BASE_MS = 30_000, BACKOFF_MAX_MS = 30 * 60_000;
/** A rejected optional field (project_ids, agentmbx) is left out for this long, then tried again (the deployed schema may catch up). */
export const PROJECT_IDS_RETRY_MS = 6 * 60 * 60_000;
/** A lease heartbeat this recent means a live session (sync-daemon's LIVE_MS). */
const LIVE_MS = 60_000;
/** A released mailbox is still posted (as away) for this long; older ones, and never-held ones, are left out and age off Nexus by ttl. */
export const RECENT_RELEASE_MS = 24 * 60 * 60_000;
export const STATE_KEY = "nexus.presence.state";
export const LINK_COMMAND = "cleo login (it enrols this host's key, then runs: agentmbx nexus link --enrolment <id> --api-url <url>)";

export interface NexusLink { enrolment_id: string; api_url: string; linked_at: string }
export type PresenceStatus = "online" | "busy" | "idle" | "away";
/** T1162: lifetime, role and task are optional on the wire (cleo-nexus T468); an ephemeral mailbox that is away has ended. */
export interface PresenceAgent { name: string; harness?: string; status: PresenceStatus; note?: string; ttl_seconds: number; project_ids: string[];
  lifetime?: MailboxLifetime; role?: string; task?: string }
/** The three fields an older Nexus refuses; without them a post has the old form. */
const KIND_FIELDS = ["lifetime", "role", "task"] as const;
export interface PresenceState {
  last_attempt_at: string | null; last_ok_at: string | null;
  last_result: "ok" | "error" | null; last_error: string | null; failures: number; next_attempt_ms: number;
  accepted: number | null; project_ids_rejected_at: string | null; host_status_rejected_at: string | null;
}
const EMPTY_STATE: PresenceState = { last_attempt_at: null, last_ok_at: null, last_result: null, last_error: null, failures: 0, next_attempt_ms: 0, accepted: null, project_ids_rejected_at: null, host_status_rejected_at: null };

/** The API origin, https only (plain http for a loopback test server). Throws with the reason. */
export function parseApiUrl(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`--api-url ${url}: not a URL`); }
  const h = u.hostname.replace(/^\[|\]$/g, "");
  const loopback = h === "localhost" || h === "127.0.0.1" || h === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error(`--api-url ${url}: must be https (plain http only for a loopback server)`);
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) throw new Error(`--api-url ${url}: give the API origin only, e.g. https://api.cleocode.dev`);
  return u.origin;
}

export function readNexusLink(home: string): NexusLink | null {
  const path = join(home, NEXUS_LINK_FILE);
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Partial<NexusLink>;
    if (typeof v.enrolment_id !== "string" || !ENROLMENT_RE.test(v.enrolment_id) || typeof v.api_url !== "string") return null;
    return { enrolment_id: v.enrolment_id, api_url: parseApiUrl(v.api_url), linked_at: typeof v.linked_at === "string" ? v.linked_at : "" };
  } catch { return null; }
}

export function writeNexusLink(home: string, enrolmentId: string, apiUrl: string, now = new Date()): NexusLink {
  if (!ENROLMENT_RE.test(enrolmentId)) throw new Error(`--enrolment ${enrolmentId}: not a Nexus enrolment id (a UUID)`);
  const link: NexusLink = { enrolment_id: enrolmentId, api_url: parseApiUrl(apiUrl), linked_at: now.toISOString() };
  const path = join(home, NEXUS_LINK_FILE);
  privatePath(path, 0o600, true);
  writeFileSync(path, JSON.stringify(link, null, 2) + "\n", { mode: 0o600 });
  return link;
}

/** Remove the link (and the post state). True when there was one. */
export function removeNexusLink(node: MbxNode): boolean {
  const path = join(node.home, NEXUS_LINK_FILE), had = existsSync(path);
  if (admittedNexusSender(node)) removeNexusSender(node, "unlinked");
  rmSync(path, { force: true });
  try { node.store.db.prepare("DELETE FROM kv WHERE k=?").run(STATE_KEY); } catch { /* best effort */ }
  return had;
}

/** The canonical message a host signs (docs/ops/host-enrolments.md "Host request signature"), UTF-8. */
export function hostRequestMessage(m: { method: string; target: string; timestamp: string; nonce: string }): string {
  return ["nexus-host-request/v1", m.method.toUpperCase(), m.target, m.timestamp, m.nonce].join("\n");
}

/** The four X-Nexus-Host-* headers for one request, signed with the host key. The nonce is single use. */
export function signHostRequest(key: KeyPair, r: { enrolmentId: string; method: string; target: string; nowMs: number; nonce?: string }): Record<string, string> {
  const timestamp = String(Math.floor(r.nowMs / 1000)), nonce = r.nonce ?? randomBytes(18).toString("base64url");
  const signature = Buffer.from(signData(key.privateKey, Buffer.from(hostRequestMessage({ method: r.method, target: r.target, timestamp, nonce }), "utf8")), "base64").toString("base64url");
  return { "x-nexus-host-enrolment": r.enrolmentId, "x-nexus-host-timestamp": timestamp, "x-nexus-host-nonce": nonce, "x-nexus-host-signature": signature };
}

/**
 * cleo-nexus T414: prove to Nexus that this host holds the key being enrolled. The text is built here, so a caller can get
 * no other signature, and it starts with a purpose of its own, so no other AgentMBX or Nexus message can be mistaken for it.
 */
export function enrolProof(node: MbxNode, o: { api: string; org: string; user: string; nonce: string }): { signature: string; ed25519_pub: string; x25519_pub: string } {
  if (/[^\x21-\x7E]/.test(o.api)) throw new Error("--api: no spaces, line breaks or control characters"); // new URL() would drop them silently
  const api = parseApiUrl(o.api);
  for (const [name, value] of [["org", o.org], ["user", o.user]] as const) if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error(`--${name}: not a Nexus id`);
  if (!/^[\x21-\x7E]{16,256}$/.test(o.nonce)) throw new Error("--nonce: not a Nexus nonce (16 to 256 printable characters)");
  const { ed25519_pub, x25519_pub } = nexusStatus(node);
  const text = ["nexus-host-enrol/v1", api, o.org, o.user, ed25519_pub, x25519_pub, o.nonce].join("\n");
  return { signature: Buffer.from(signData(node.key.privateKey, Buffer.from(text, "utf8")), "base64").toString("base64url"), ed25519_pub, x25519_pub };
}

/** agentmbx cli names to Nexus harness names; anything that is not a known harness is left out. */
export function harnessOf(cli: string | null | undefined): string | undefined {
  if (!cli || cli === "unknown" || cli === "cli") return undefined;
  const h = cli === "claude" ? "claude-code" : cli.toLowerCase();
  return HARNESS_RE.test(h) ? h : undefined;
}

/** A note without control characters, at most NOTE_MAX. */
function noteOf(role: string | null, description: string | null): string | undefined {
  const text = [role, description].filter((s): s is string => !!s && !!s.trim()).map((s) => s.trim()).join(": ").replace(/\p{Cc}+/gu, " ").trim();
  if (!text) return undefined;
  return text.length > NOTE_MAX ? text.slice(0, NOTE_MAX - 3).trimEnd() + "..." : text;
}

/** The role as Nexus takes it: one line, at most MAILBOX_ROLE_MAX characters. */
function roleOf(role: string | null): string | undefined {
  return role?.replace(/\p{Cc}+/gu, " ").trim().slice(0, MAILBOX_ROLE_MAX).trimEnd() || undefined;
}

/**
 * Local mailboxes worth listing: live lease = online, held but silent = idle, released within RECENT_RELEASE_MS = away.
 * A persistent mailbox is always listed (away when nobody holds it). Never-held and long-released mailboxes are left out and
 * counted in `hidden`. Presence stays partial, so a missing name never means gone: a released or dead worker's ephemeral
 * mailbox is posted as away for RECENT_RELEASE_MS like any other, also after its handover retired it, and that is how Nexus
 * learns that it ended.
 */
export function presenceView(node: MbxNode, nowMs = Date.now()): { agents: PresenceAgent[]; hidden: number } {
  const db = node.store.db;
  const ids = db.prepare(`SELECT name, role, description FROM identities WHERE ${notSlot("name")}`).all() as { name: string; role: string | null; description: string | null }[];
  const local = db.prepare(`SELECT name, role, cli, description FROM agents WHERE host=? AND ${notSlot("name")}`).all(node.host) as { name: string; role: string | null; cli: string | null; description: string | null }[];
  const leases = new Map((db.prepare("SELECT name, cli, heartbeat_at, released_at FROM identity_leases").all() as { name: string; cli: string; heartbeat_at: number; released_at: number | null }[]).map((r) => [r.name, r]));
  const projects = new Map<string, string[]>();
  for (const r of db.prepare("SELECT DISTINCT name, project_key FROM identity_projects WHERE project_key IS NOT NULL ORDER BY name, project_key").all() as { name: string; project_key: string }[]) {
    const list = projects.get(r.name) ?? [];
    list.push(r.project_key);
    projects.set(r.name, list);
  }
  const byName = new Map<string, { role: string | null; description: string | null; cli: string | null }>();
  for (const r of local) byName.set(r.name, { role: r.role, description: r.description, cli: r.cli });
  for (const r of ids) byName.set(r.name, { role: r.role ?? byName.get(r.name)?.role ?? null, description: r.description ?? byName.get(r.name)?.description ?? null, cli: byName.get(r.name)?.cli ?? null });
  const kinds = node.mailboxKinds(), leads = appointedLeads(db, node.host);
  // A handed-over ephemeral mailbox has no agents row left; its record still names it.
  for (const [name, kind] of kinds) if (kind.ended && !byName.has(name) && !isSlotName(name)) byName.set(name, { role: null, description: null, cli: null });
  const out: PresenceAgent[] = [];
  let hidden = 0;
  for (const [name, a] of [...byName].sort(([x], [y]) => x.localeCompare(y))) {
    if (!NAME_RE.test(name) || name === "cleo-rpc") continue; // Nexus lists the host's cleo-rpc mailbox itself
    const kind = kinds.get(name), role = roleOf(kind?.role ?? a.role), lifetime = mailboxLifetime(kind, leads.has(name));
    const lease = leases.get(name);
    // The handover deleted the released lease: the record's `ended` then says when the mailbox was released, and what held it.
    const ended = !lease && lifetime === "ephemeral" ? kind?.ended : undefined;
    const releasedAt = lease ? lease.released_at : ended ? Date.parse(ended.at) : null;
    if (lifetime !== "persistent" && ((!lease && !ended) || (releasedAt != null && nowMs - releasedAt > RECENT_RELEASE_MS))) { hidden++; continue; }
    const status: PresenceStatus = !lease || lease.released_at != null ? "away" : nowMs - lease.heartbeat_at < LIVE_MS ? "online" : "idle";
    const harness = harnessOf(lease?.cli ?? ended?.harness ?? a.cli), note = noteOf(a.role, a.description);
    out.push({ name, ...(harness ? { harness } : {}), status, ...(note ? { note } : {}), ttl_seconds: TTL_SECONDS,
      project_ids: (projects.get(name) ?? ended?.project_ids ?? []).slice(0, MAX_PROJECT_IDS),
      ...(lifetime ? { lifetime } : {}), ...(role ? { role } : {}), ...(kind?.task ? { task: kind.task } : {}) });
  }
  return { agents: out, hidden };
}
/** The mailboxes one post lists (presenceView without the count). */
export const presenceAgents = (node: MbxNode, nowMs = Date.now()): PresenceAgent[] => presenceView(node, nowMs).agents;

// A previous enrolment's success, backoff or schema fallback says nothing about a new link.
// linked_at distinguishes an unlink/relink to the same enrolment while a post is in flight.
function linkIdentity(link: NexusLink): string {
  return JSON.stringify([link.api_url, link.enrolment_id, link.linked_at]);
}
function readStateForLink(node: MbxNode, link: NexusLink | null): PresenceState {
  if (!link) return { ...EMPTY_STATE };
  try {
    const { link_id, ...state } = JSON.parse(node.store.get(STATE_KEY) ?? "{}");
    if (link_id === linkIdentity(link)) return { ...EMPTY_STATE, ...state };
  } catch { /* No usable record for this link. */ }
  return { ...EMPTY_STATE };
}
export function readPresenceState(node: MbxNode): PresenceState {
  return readStateForLink(node, readNexusLink(node.home));
}
function writeState(node: MbxNode, link: NexusLink, s: PresenceState): void {
  node.store.set(STATE_KEY, JSON.stringify({ ...s, link_id: linkIdentity(link) }));
}

/** nowMs is the scheduler clock (backoff, debounce, state); requests are always signed with the real clock. */
export interface PostDeps { fetch?: typeof fetch; nowMs?: number; timeoutMs?: number }
export interface PostOutcome { ok: boolean; posts: number; accepted: number; error?: string; projectIdsDropped: boolean; hostStatusDropped: boolean;
  /** T1162: a 400 answered a post that carried lifetime, role or task, and the old form was sent instead (remembered when it went through). */
  kindDropped: boolean }

const reasonOf = (text: string): string => /"reason"\s*:\s*"([A-Za-z0-9_-]{1,64})"/.exec(text)?.[1] ?? /"code"\s*:\s*"([A-Za-z0-9_-]{1,64})"/.exec(text)?.[1] ?? "";
/** T1162: the link whose Nexus refused lifetime, role and task. Process memory only: the old form is posted until a restart or a new link. */
const oldFormLink = new WeakMap<MbxNode, string>();
/** A 400 that names the project ids field: the deployed schema refuses unknown keys. */
export const rejectsProjectIds = (status: number, text: string): boolean => status === 400 && text.includes(PROJECT_IDS_FIELD);
const rejectsHostStatus = (status: number, text: string): boolean => status === 400 && text.includes(HOST_STATUS_FIELD);

/** Post the agents to Nexus in batches of 50 (an empty list is one heartbeat). Never throws. */
export async function postPresence(node: MbxNode, link: NexusLink, agents: PresenceAgent[], deps: PostDeps = {}): Promise<PostOutcome> {
  const f = deps.fetch ?? fetch, nowMs = deps.nowMs ?? Date.now(), state = readStateForLink(node, link);
  const refused = (at: string | null) => !!at && nowMs - Date.parse(at) < PROJECT_IDS_RETRY_MS;
  let withIds = !refused(state.project_ids_rejected_at), withStatus = !refused(state.host_status_rejected_at);
  let dropped = false, statusDropped = false, accepted = 0, posts = 0;
  let withKind = oldFormLink.get(node) !== linkIdentity(link), kindDropped = false;
  const withoutKind = ({ lifetime, role, task, ...old }: Omit<PresenceAgent, "project_ids">) => old;
  const batches: PresenceAgent[][] = [];
  for (let i = 0; i < agents.length; i += MAX_AGENTS_PER_POST) batches.push(agents.slice(i, i + MAX_AGENTS_PER_POST));
  if (!batches.length) batches.push([]);
  const send = async (batch: PresenceAgent[]): Promise<{ status: number; text: string }> => {
    const body = { agents: batch.map(({ project_ids, ...all }) => { const a = withKind ? all : withoutKind(all); return withIds ? { ...a, [PROJECT_IDS_FIELD]: project_ids } : a; }),
      ...(withStatus ? { [HOST_STATUS_FIELD]: { version: version(), daemon: "running" } } : {}) }; // only the daemon posts
    const headers = { "content-type": "application/json", ...signHostRequest(node.key, { enrolmentId: link.enrolment_id, method: "POST", target: PRESENCE_PATH, nowMs: Date.now() }) /* the real clock: Nexus checks it */ };
    posts++;
    const res = await f(link.api_url + PRESENCE_PATH, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000) });
    return { status: res.status, text: (await res.text().catch(() => "")).slice(0, 4096) };
  };
  try {
    for (const batch of batches) {
      let r = await send(batch);
      for (;;) { // a server may name the refused fields one at a time, in either order; each is dropped at most once
        const noStatus = withStatus && rejectsHostStatus(r.status, r.text), noIds = withIds && rejectsProjectIds(r.status, r.text);
        // T1162: an older Nexus answers 400 to lifetime, role and task: a 400 that names one of them, or names neither other field.
        const noKind = withKind && r.status === 400 && batch.some((a) => KIND_FIELDS.some((f) => a[f] !== undefined))
          && (KIND_FIELDS.some((f) => r.text.includes(f)) || !(r.text.includes(PROJECT_IDS_FIELD) || r.text.includes(HOST_STATUS_FIELD)));
        if (!noStatus && !noIds && !noKind) break;
        if (noKind) { withKind = false; kindDropped = true; }
        if (noStatus) { withStatus = false; statusDropped = true; }
        if (noIds) {
          withIds = false; dropped = true;
          try { node.store.audit("nexus.presence.project_ids_rejected", { status: r.status }); } catch { /* audit is best effort */ }
        }
        r = await send(batch);
      }
      if (r.status < 200 || r.status >= 300) return { ok: false, posts, accepted, error: `HTTP ${r.status}${reasonOf(r.text) ? " " + reasonOf(r.text) : ""}`, projectIdsDropped: dropped, hostStatusDropped: statusDropped, kindDropped };
      try { const n = (JSON.parse(r.text) as { data?: { accepted?: unknown }; accepted?: unknown }); const a = n.data?.accepted ?? n.accepted; accepted += typeof a === "number" ? a : batch.length; } catch { accepted += batch.length; }
    }
    if (kindDropped) oldFormLink.set(node, linkIdentity(link)); // the old form went through: the refusal was about these fields
    return { ok: true, posts, accepted, projectIdsDropped: dropped, hostStatusDropped: statusDropped, kindDropped };
  } catch (e) {
    const name = (e as Error)?.name === "TimeoutError" ? "timeout" : "network error";
    return { ok: false, posts, accepted, error: name, projectIdsDropped: dropped, hostStatusDropped: statusDropped, kindDropped };
  }
}

/** The scheduler's memory between ticks (in process: a restart posts at once). */
export interface PresenceTimer { digest: string | null; changedAt: number; lastPostMs: number; busy: boolean }
export const newPresenceTimer = (): PresenceTimer => ({ digest: null, changedAt: 0, lastPostMs: 0, busy: false });

/**
 * One scheduler pass. Unlinked: returns "unlinked" before any network call. Otherwise posts when the mailbox set changed
 * and has held for DEBOUNCE_MS, or when the heartbeat is due, unless a failure backoff is still running.
 */
export async function presenceTick(node: MbxNode, timer: PresenceTimer, deps: PostDeps = {}): Promise<"unlinked" | "skipped" | "posted" | "failed"> {
  const link = readNexusLink(node.home);
  if (!link) return "unlinked";
  if (timer.busy) return "skipped";
  const nowMs = deps.nowMs ?? Date.now();
  const agents = presenceAgents(node, nowMs);
  const digest = createHash("sha256").update(JSON.stringify(agents)).digest("hex");
  if (digest !== timer.digest) { timer.digest = digest; timer.changedAt = nowMs; }
  const state = readStateForLink(node, link);
  if (!state.last_attempt_at) timer.lastPostMs = 0; // publish a new link immediately, even with unchanged mailboxes
  if (nowMs < state.next_attempt_ms) return "skipped";
  const changed = timer.changedAt > timer.lastPostMs && nowMs - timer.changedAt >= DEBOUNCE_MS;
  const heartbeat = nowMs - timer.lastPostMs >= HEARTBEAT_MS;
  if (!changed && !heartbeat && timer.lastPostMs !== 0) return "skipped";
  timer.busy = true;
  try {
    const r = await postPresence(node, link, agents, { ...deps, nowMs });
    const current = readNexusLink(node.home);
    if (!current) return "unlinked";
    if (linkIdentity(current) !== linkIdentity(link)) return "skipped";
    const at = new Date(nowMs).toISOString(), next = readStateForLink(node, link);
    next.last_attempt_at = at;
    if (r.projectIdsDropped) next.project_ids_rejected_at = at;
    if (r.hostStatusDropped) next.host_status_rejected_at = at;
    if (r.ok) {
      timer.lastPostMs = nowMs;
      Object.assign(next, { last_ok_at: at, last_result: "ok", last_error: null, failures: 0, next_attempt_ms: 0, accepted: r.accepted });
    } else {
      const failures = next.failures + 1;
      Object.assign(next, { last_result: "error", last_error: r.error ?? "failed", failures, next_attempt_ms: nowMs + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1)) });
    }
    writeState(node, link, next);
    return r.ok ? "posted" : "failed";
  } finally { timer.busy = false; }
}

/** The daemon's presence timer (unref'd). Nothing it does can throw into the daemon or delay mail. */
export function armNexusPresence(node: MbxNode, deps: PostDeps & NexusDeps = {}): void {
  const timer = newPresenceTimer();
  let asking = false;
  const run = tolerateBusy("nexus presence", () => presenceTick(node, timer, deps).then(async result => {
    // Recheck the sender on heartbeats for key changes. Waiting for the phone never holds up presence or mail.
    if (asking || (result !== "posted" && result !== "failed")) return;
    asking = true;
    try {
      const { connectNexusSender } = await import("./nexus-sender.ts");
      await connectNexusSender(node, { agent: "agentmbx-daemon", ttlMs: APPROVAL_MAX_TTL_MS }, deps);
    } finally { asking = false; }
  }).catch((e: unknown) => {
    process.stderr.write(`[mbx] nexus presence: ${(e as Error)?.message ?? "failed"}\n`);
  }));
  setInterval(run, CHECK_MS).unref();
  setTimeout(run, 3_000).unref();
}

/** What `nexus status` and doctor show. Public keys only: what CLEO enrols. */
export function nexusStatus(node: MbxNode) {
  const link = readNexusLink(node.home), s = readStateForLink(node, link);
  return {
    linked: !!link, enrolment_id: link?.enrolment_id ?? null, api_url: link?.api_url ?? null, linked_at: link?.linked_at ?? null,
    host_name: node.host, nexus_host_name: nexusHostName(node) === node.host ? null : nexusHostName(node), // T1178
    ed25519_pub: Buffer.from(node.key.publicKey, "base64").toString("base64url"),
    x25519_pub: Buffer.from(node.encKey.publicKey, "base64").toString("base64url"),
    last_attempt_at: s.last_attempt_at, last_ok_at: s.last_ok_at, last_result: s.last_result, last_error: s.last_error,
    failures: s.failures, accepted: s.accepted, project_ids_rejected_at: s.project_ids_rejected_at,
    hidden: presenceView(node).hidden, // T1162: local mailboxes a post leaves out
  };
}

/** doctor's nexus-presence line. */
export function nexusPresenceCheck(node: MbxNode): { id: "nexus-presence"; level: "ok" | "info" | "warn"; label: string; fix?: string } {
  const st = nexusStatus(node);
  if (!st.linked) return { id: "nexus-presence", level: "info", label: "Cleo Nexus presence: this host is not linked, so its agents are not published to cleocode.dev", fix: LINK_COMMAND };
  const refusal = nexusMailRefusal(node);
  if (refusal && st.last_result !== "error") return { id: "nexus-presence", level: "warn", label: refusal };
  const ids = st.project_ids_rejected_at ? `; Nexus refused ${PROJECT_IDS_FIELD} at ${st.project_ids_rejected_at}, so posts leave it out for now` : "";
  if (!st.last_attempt_at) return { id: "nexus-presence", level: "info", label: `Cleo Nexus presence: linked to ${st.api_url} (enrolment ${st.enrolment_id}); no post yet (the daemon posts within seconds of starting)` };
  if (st.last_result === "ok") return { id: "nexus-presence", level: "ok", label: `Cleo Nexus presence: last post ${st.last_ok_at} ok (${st.accepted ?? 0} mailbox(es)) to ${st.api_url}${ids}` };
  const last = st.last_ok_at ? `last success ${st.last_ok_at}` : "never succeeded";
  return { id: "nexus-presence", level: refusal || st.failures >= 3 ? "warn" : "info",
    label: `Cleo Nexus presence: last post ${st.last_attempt_at} failed (${st.last_error}), ${st.failures} failure(s) in a row, ${last}${refusal ? ". " + refusal : "; mail is not affected"}${ids}`,
    ...(st.failures >= 3 ? { fix: /host-revoked|host-pending|enrolment-not-active/.test(st.last_error ?? "") ? `the enrolment is not active: re-enrol with ${LINK_COMMAND}` : /expired/.test(st.last_error ?? "") ? "fix this host's clock (Nexus accepts 300 s of skew)" : "check the network and the API URL (agentmbx nexus status)" } : {}) };
}
