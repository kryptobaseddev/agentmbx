// Host sync tick (T262). armDaemonSync is the one call the daemon case in src/cli.ts
// will make after PR #118 merges (#118 also edits that file). With no link record,
// syncOnce returns before fetch and before loadSyncSnapshot runs.
import { homedir, userInfo } from "node:os";
import { missedCount } from "./catchup.ts";
import { readCloudEnrolment, readCloudKey } from "./cloud-key.ts";
import { fingerprint, signData } from "./crypto.ts";
import type { MbxNode } from "./node.ts";
import { storedPolicies } from "./policy.ts";
import { activeLead } from "./lead-record.ts";
import { projectKey, projectKeyAsync } from "./project-key.ts";
import { storedRepoAssociations, repoAssociation } from "./repo-association.ts";
import { relayFor } from "./relay-client.ts";
import { relayState } from "./relay-v2.ts";
import { ensureLink, newSyncNonce, syncOnce, type SyncDeps, type SyncResult, type SyncSigner } from "./sync-client.ts";
import { allowStatus } from "./status-sync.ts";
import { CAPS, PATH_FLAG_PREFIX, PROJECT_KEY_RE, type AgentInput, type HostInput, type LeadInput, type PathInput, type PolicyInput, type ReceiptInput, type SyncSnapshot, type ThreadInput } from "./sync-projection.ts";
import { notSlot } from "./project-slot.ts";
import { mailboxLiveness } from "./receipts.ts";
import { RELAY_LAST_PULL_KEY } from "./relay-v2.ts";
import { phantomMailboxes } from "./stranded.ts";
import { ARCHIVED_DELIVERY_SQL, type Store } from "./store.ts";
import { version } from "./version.ts";

export const SYNC_INTERVAL_MS = 15_000;
const LIVE_MS = 60_000;
const KINDS = new Set(["message", "request", "reply", "status", "decision", "alert", "task"]);
const DELIVERY_STATES = new Set(["queued", "handed-over", "delivered", "notified", "read", "acked", "forwarded", "returned"]);
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const ADDR_RE = /^[a-z0-9][a-z0-9-]{1,39}@[a-z0-9][a-z0-9-]{1,39}$/;

export type SyncSource = Omit<SyncSnapshot, "now" | "seq" | "full" | "contract" | "contractAllowsProjectPaths" | "contractAllowsProjectLeads" | "contractAllowsRepo" | "sentReceipts">;

export interface SyncTickDeps {
  fetch?: typeof fetch;
  now?: number;
  /** Tests pass a pure key function. Production shares the daemon's async origin cache. */
  projectKeyOf?: (project: string) => string | undefined;
  audit?: SyncDeps["audit"];
}

type AgentRow = { name: string; role: string | null; cli: string | null; last_seen: string | null };
type LeaseRow = { name: string; cli: string; claimed_at: number; heartbeat_at: number; released_at: number | null };
type MsgRow = { id: string; thread: string; kind: string; from_addr: string; trust: string; ts: string; origin: string; hop: unknown };
type DelRow = { msg_id: string; agent: string; state: string; updated_at: string };

/** Columns are listed on purpose: body, subject, envelope, description, note, session_id, pid, and token are never read. */
export function loadSyncSnapshot(node: MbxNode, ctx: { contractAllowsProjectPaths: boolean; lastAck?: string | null }, projectKeyOf: (project: string) => string | undefined = projectKey): SyncSource {
  const db = node.store.db;
  const hostName = node.host;
  const identities = db.prepare("SELECT name, role FROM identities").all() as { name: string; role: string }[];
  const localAgents = db.prepare("SELECT name, role, cli, last_seen FROM agents WHERE host=?").all(hostName) as AgentRow[];
  const leases = db.prepare("SELECT name, cli, claimed_at, heartbeat_at, released_at FROM identity_leases").all() as LeaseRow[];
  const projects = db.prepare("SELECT name, project, last_seen FROM identity_projects ORDER BY last_seen ASC").all() as { name: string; project: string; last_seen: string }[];
  // T493: a project mailbox slot is not an agent; its counts and delivery rows stay out of the read model.
  // T927: archived copies are retired by their holder, so they leave the unread count (undo brings them back).
  const unreadRows = db.prepare(`SELECT d.agent, COUNT(*) AS n FROM deliveries d WHERE d.state <> 'acked' AND ${notSlot("d.agent")} AND NOT ${ARCHIVED_DELIVERY_SQL} GROUP BY d.agent`).all() as { agent: string; n: number }[];
  const messages = db.prepare("SELECT id, thread, kind, from_addr, trust, ts, origin, json_extract(envelope, '$.meta.hop') AS hop FROM messages").all() as MsgRow[];
  const deliveries = db.prepare(`SELECT msg_id, agent, state, updated_at FROM deliveries WHERE ${notSlot("agent")}`).all() as DelRow[];

  const byName = new Map<string, AgentRow>();
  for (const row of localAgents) byName.set(row.name, row);
  const leaseByName = new Map(leases.map((row) => [row.name, row]));
  const unread = new Map(unreadRows.map((row) => [row.agent, Number(row.n) || 0]));
  const keysByAgent = new Map<string, string[]>();
  const newestPath = new Map<string, { absolute: string; at: string }>();
  // T330: the key recorded when the folder was bound comes first, so a removed worktree keeps its project; else read it now.
  const repos = storedRepoAssociations(db);
  for (const row of projects) {
    let key: string | undefined = repos.get(row.project)?.remote_key ?? undefined;
    if (!key) try { key = projectKeyOf(row.project); } catch { key = undefined; }
    if (!key) continue;
    const mine = keysByAgent.get(row.name) ?? [];
    if (!mine.includes(key)) { mine.push(key); keysByAgent.set(row.name, mine); }
    const prev = newestPath.get(key);
    if (!prev || row.last_seen >= prev.at) newestPath.set(key, { absolute: row.project, at: row.last_seen });
  }

  const names = new Set<string>([...identities.map((row) => row.name), ...localAgents.map((row) => row.name)]);
  const roleOf = new Map(identities.map((row) => [row.name, row.role]));
  // T640: the per-agent repo association for sync contract 3. The association's remote key is already the
  // project key; the worktree count is the number of distinct worktree tops (git_root) recorded for the
  // same repository root. Only the key and the count leave the host — never a path, a raw URL or a branch.
  const worktreesByRoot = new Map<string, Set<string>>();
  for (const a of repos.values()) {
    if (!a.git_root || !a.repo_root) continue;
    const set = worktreesByRoot.get(a.repo_root) ?? new Set<string>();
    set.add(a.git_root);
    worktreesByRoot.set(a.repo_root, set);
  }
  const repoByAgent = new Map<string, { key: string; worktrees: number }>();
  for (const [name, agentKeys] of keysByAgent) {
    let best: { key: string; at: string; worktrees: number } | null = null;
    for (const key of agentKeys) {
      const np = newestPath.get(key);
      if (!np) continue;
      const a = repos.get(np.absolute) ?? repoAssociation(np.absolute);
      if (!a?.repo_root) continue;
      const worktrees = worktreesByRoot.get(a.repo_root)?.size ?? 1;
      if (!best || np.at > best.at) best = { key, at: np.at, worktrees };
    }
    if (best) repoByAgent.set(name, { key: best.key, worktrees: Math.min(64, best.worktrees) });
  }
  const nowMs = Date.now();
  const phantoms = new Set(safe(() => phantomMailboxes(node).map((p) => p.name), [] as string[]));
  const agents: AgentInput[] = [];
  for (const name of names) {
    const row = byName.get(name);
    const lease = leaseByName.get(name);
    const held = lease && lease.released_at == null ? { cli: lease.cli, since: new Date(lease.claimed_at).toISOString() } : null;
    const live = lease != null && lease.released_at == null && nowMs - lease.heartbeat_at < LIVE_MS;
    agents.push({
      name,
      role: roleOf.get(name) ?? row?.role ?? null,
      cli: row?.cli ?? null,
      state: lease?.released_at != null ? "offline" : live ? "live" : lease ? "idle" : "unknown",
      unread: unread.get(name) ?? 0,
      missed: missedFor(node.store, name),
      project_keys: keysByAgent.get(name) ?? [],
      holder: held,
      last_seen_at: row?.last_seen ?? null,
      repo: repoByAgent.get(name) ?? null,
      issues: agentIssues(node, name, unread.get(name) ?? 0, phantoms),
    });
  }

  const msgById = new Map(messages.map((row) => [row.id, row]));
  const threads = new Map<string, ThreadInput>();
  for (const row of messages) {
    let thread = threads.get(row.thread);
    if (!thread) {
      thread = { thread_id: row.thread, subject_hash: null, project_keys: [], participants: [], kind_counts: {}, state_counts: {}, trust: [], max_relay_depth: 0, started_at: row.ts, updated_at: row.ts };
      threads.set(row.thread, thread);
    }
    if (KINDS.has(row.kind)) thread.kind_counts[row.kind as keyof ThreadInput["kind_counts"]] = (thread.kind_counts[row.kind as keyof ThreadInput["kind_counts"]] ?? 0) + 1;
    const trust = row.trust === "legacy" ? "unverified" : row.trust;
    if ((trust === "local" || trust === "verified" || trust === "unverified") && !thread.trust.includes(trust)) thread.trust.push(trust);
    if (ADDR_RE.test(row.from_addr) && !thread.participants.includes(row.from_addr)) thread.participants.push(row.from_addr);
    if (row.ts < thread.started_at) thread.started_at = row.ts;
    if (row.ts > thread.updated_at) thread.updated_at = row.ts;
    const hop = hopOf(row.hop);
    if (hop > thread.max_relay_depth) thread.max_relay_depth = hop;
  }
  for (const row of deliveries) {
    const msg = msgById.get(row.msg_id);
    const thread = msg ? threads.get(msg.thread) : undefined;
    if (!thread || !DELIVERY_STATES.has(row.state)) continue;
    thread.state_counts[row.state as keyof ThreadInput["state_counts"]] = (thread.state_counts[row.state as keyof ThreadInput["state_counts"]] ?? 0) + 1;
    const addr = NAME_RE.test(row.agent) && NAME_RE.test(hostName) ? `${row.agent}@${hostName}` : "";
    if (addr && !thread.participants.includes(addr)) thread.participants.push(addr);
  }

  const hostFp = fingerprint(node.key.publicKey);
  const receipts: ReceiptInput[] = deliveries.map((row) => {
    const msg = msgById.get(row.msg_id);
    return {
      message_id: row.msg_id,
      thread_id: msg?.thread ?? "",
      kind: msg?.kind ?? "",
      from: msg?.from_addr ?? "",
      to: NAME_RE.test(row.agent) && NAME_RE.test(hostName) ? `${row.agent}@${hostName}` : row.agent,
      state: row.state,
      at: row.updated_at,
      signed_by_host_fp: hostFp,
    };
  });

  let home = "";
  let username = "";
  try { home = homedir(); username = userInfo().username; } catch { /* path redaction then omits rather than inventing a home */ }
  const windows = process.platform === "win32";
  const paths: PathInput[] = [];
  if (ctx.contractAllowsProjectPaths) {
    for (const [project_key, row] of newestPath) {
      if (node.store.get(`${PATH_FLAG_PREFIX}${project_key}`) !== "1") continue;
      paths.push({ project_key, absolute: row.absolute, home, username, windows });
    }
  }

  // Always collected. projectSync attaches host.project_leads only when the spoken contract lists it.
  // The checkout path is the lookup key and is not a field: a signature over that path would leak it.
  const leads: LeadInput[] = [];
  const seenLead = new Set<string>();
  for (const row of db.prepare("SELECT DISTINCT project FROM project_leads ORDER BY project").all() as { project: string }[]) {
    if (leads.length >= CAPS.leads) break;
    const rec = activeLead(node, row.project);
    if (!rec || !NAME_RE.test(rec.agent) || !NAME_RE.test(rec.host)) continue;
    let key: string | undefined;
    try { key = projectKeyOf(row.project); } catch { key = undefined; }
    if (!key || !PROJECT_KEY_RE.test(key) || seenLead.has(key)) continue;
    seenLead.add(key);
    leads.push({ project_key: key, agent: rec.agent, host: rec.host, exp: rec.exp, id: rec.id });
  }

  const policies = policyInputs(node, nowMs);
  const enrolled = relayEnrolled(node);
  const relayUrl = relayFor(node);
  const relay = relayUrl ? relayState(node, relayUrl) : null;
  const keyAdExpiry = typeof relay?.enc_ad_exp === "string" ? relay.enc_ad_exp : null;
  const approved = node.peers().filter((peer) => peer.state === "approved");
  const outbox = db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number };
  const membersByKey = new Map<string, string[]>();
  for (const agent of agents) {
    for (const key of agent.project_keys) {
      const list = membersByKey.get(key) ?? [];
      if (!list.includes(agent.name)) list.push(agent.name);
      membersByKey.set(key, list);
    }
  }
  const status = allowStatus({
    schema: "mbx.status/v2",
    mbx_version: version(),
    identities: agents.map((agent) => {
      const policy = policies.find((row) => row.to.agents.length === 0 || row.to.agents.includes(agent.name));
      return {
        name: agent.name, role: agent.role,
        state: agent.state,
        registered: identities.some((row) => row.name === agent.name),
        lease: agent.holder ? { holder_cli: agent.holder.cli, verified: agent.state === "live" } : null,
        unread: agent.unread, harness_cli: agent.cli,
        policy: policy ? { level: policy.level, classes: policy.classes } : { level: "ask", classes: [] },
      };
    }),
    outbox_unsent: outbox.n,
    cloud: { relay_enrolled: enrolled, last_ack: ctx.lastAck ?? null, key_ad_expiry: keyAdExpiry, account: null },
    devices: approved.map((peer) => ({ host: peer.host, reachability: "unknown", last_presence: null })),
    projects: [...membersByKey.entries()].map(([key, members]) => {
      const lead = leads.find((row) => row.project_key === key);
      const cli = lead ? agents.find((agent) => agent.name === lead.agent)?.cli : undefined;
      return { lead: lead && cli ? { name: lead.agent, cli } : null, members };
    }),
    resolved_by: agents.some((agent) => agent.state === "live") ? "lease" : "manual",
  });
  return {
    host: {
      daemon_version: version(),
      os: osOf(process.platform),
      owner_fp: node.ownerPub ? fingerprint(node.ownerPub) : null,
      authority_owner: node.ownerPub != null,
      relay_enrolled: enrolled || node.store.get(RELAY_LAST_PULL_KEY) != null,
      relay_last_pull_at: node.store.get(RELAY_LAST_PULL_KEY) ?? null,
      peers: approved.flatMap((peer) => {
        const host_key_fp = peerFp(peer.pubkey);
        return host_key_fp ? [{ host_name: peer.host, host_key_fp, last_seen_at: null }] : [];
      }),
      findings: [],
    },
    agents,
    threads: [...threads.values()],
    receipts,
    policies,
    approvals: [],
    paths,
    leads,
    ...(status ? { status } : {}),
  };
}

function syncSigner(home: string, nowMs: number): SyncSigner | undefined {
  const enrolment = readCloudEnrolment(home);
  const key = readCloudKey(home);
  if (!enrolment || !key) return undefined;
  let apiOrigin: string;
  try { apiOrigin = new URL(enrolment.resources.api).origin; }
  catch { return undefined; }
  return {
    hostId: enrolment.host_id,
    apiOrigin,
    sign: (message) => signData(key.privateKey, message),
    timestamp: () => Math.floor(nowMs / 1000),
    nonce: newSyncNonce,
  };
}

export async function syncTick(node: MbxNode, deps: SyncTickDeps = {}): Promise<SyncResult> {
  const projectKeyOf = deps.projectKeyOf ?? projectKeyAsync;
  const now = deps.now ?? Date.now();
  try {
    if (ensureLink(node.store, readCloudEnrolment(node.home))) node.store.audit("sync.linked", {});
  } catch { /* an unreadable enrolment leaves the host unlinked; syncOnce reports that */ }
  return syncOnce({
    signer: syncSigner(node.home, now),
    kv: node.store,
    fetch: deps.fetch ?? fetch,
    now,
    audit: (event, detail) => {
      try { node.store.audit(event, detail); } catch { /* the batch already moved; a busy audit is not a retry */ }
      deps.audit?.(event, detail);
    },
    source: async (ctx) => {
      // Only fresh batches need Git. Resolve one folder at a time, then re-read the rows and
      // path consent together. A folder added during lookup can wait until the next tick.
      const db = node.store.db;
      const repos = storedRepoAssociations(db);
      const folders = new Set<string>();
      for (const { project } of db.prepare("SELECT DISTINCT project FROM identity_projects").all() as { project: string }[]) {
        if (!repos.get(project)?.remote_key) folders.add(project);
      }
      if (ctx.contractAllowsProjectLeads) {
        for (const { project } of db.prepare("SELECT DISTINCT project FROM project_leads").all() as { project: string }[]) {
          if (activeLead(node, project)) folders.add(project);
        }
      }
      const keys = new Map<string, string>();
      for (const project of folders) {
        try {
          const key = await projectKeyOf(project);
          if (key) keys.set(project, key);
        } catch { /* one unreadable origin does not discard the batch */ }
      }
      return loadSyncSnapshot(node, ctx, project => keys.get(project));
    },
  });
}

/** One unref'd 15s tick, plus a short first delay. The cli daemon case calls this once. */
export function armDaemonSync(node: MbxNode, deps?: SyncTickDeps): void {
  let busy = false;
  const run = (): void => {
    if (busy) return;
    busy = true;
    void syncTick(node, deps).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      if (message && !message.includes("/") && !message.includes("\\")) process.stderr.write(`[mbx] sync ${message}\n`);
    }).finally(() => { busy = false; });
  };
  setInterval(run, SYNC_INTERVAL_MS).unref();
  setTimeout(run, 5_000).unref();
}

function policyInputs(node: MbxNode, nowMs: number): PolicyInput[] {
  const { valid } = storedPolicies(node.store.db);
  return valid.map((row) => {
    const scope = policyScope(row.rec.projects);
    const exp = row.rec.exp === null ? Infinity : Date.parse(row.rec.exp);
    const state = row.revoked ? "revoked" : Number.isFinite(exp) && exp <= nowMs ? "expired" : "active";
    return {
      policy_id: row.rec.id,
      level: row.rec.level,
      classes: row.rec.classes,
      to: row.rec.to,
      from: row.rec.from,
      project_keys: scope.project_keys,
      has_local_scope: scope.has_local_scope,
      issued_at: row.rec.iat,
      expires_at: row.rec.exp,
      owner_fp: row.rec.owner_fp,
      source: "cli",
      command_id: null,
      state,
      provisional: false,
    };
  });
}

/** A forge or h: key is eligible for the wire. Any other slash path stays local. */
export function policyScope(projects: string[] | undefined): { project_keys: string[]; has_local_scope: boolean } {
  const project_keys: string[] = [];
  let has_local_scope = false;
  for (const project of projects ?? []) {
    if (PROJECT_KEY_RE.test(project)) {
      if (!project_keys.includes(project)) project_keys.push(project);
      continue;
    }
    if (project.includes("/") || project.includes("\\")) has_local_scope = true;
  }
  return { project_keys, has_local_scope };
}

function relayEnrolled(node: MbxNode): boolean {
  if (relayFor(node)) return true;
  return node.store.db.prepare("SELECT 1 AS n FROM kv WHERE k LIKE 'relay-enrolled:%' LIMIT 1").get() != null;
}

function missedFor(store: Store, name: string): number {
  try {
    const n = missedCount(store, name).missed;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch { return 0; }
}

function osOf(platform: NodeJS.Platform): HostInput["os"] {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return "other";
}

function hopOf(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : typeof value === "string" ? Number(value) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function peerFp(publicKey: string): string | null {
  try {
    const fp = fingerprint(publicKey);
    return /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(fp) ? fp : null;
  } catch { return null; }
}

function safe<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** T788: the same tests `agentmbx doctor` uses (strandedMail): unread mail no live session will see, and phantom mailboxes. */
function agentIssues(node: MbxNode, name: string, unread: number, phantoms: Set<string>): string[] {
  const issues: string[] = [];
  if (phantoms.has(name)) issues.push("phantom_mailbox");
  else if (unread > 0 && name !== "owner" && !safe(() => mailboxLiveness(node, name).live, true)) issues.push("stranded_mail");
  return issues;
}
