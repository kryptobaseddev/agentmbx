// Recovery inventory reads old and current stores without initializing, migrating or expiring them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codexHomeKey } from "./codex-home.ts";
import { inspectLeaseProcess, type IdentityLease, type ProcessEvidence } from "./identity-leases.ts";
import { activityKey, holderProviderView, parseActivity, parseProviderRecord, type LeaseActivity, type RecordedProvider } from "./identity-availability.ts";
import { livenessSnapshot, type AgentLiveness, type SessionRow } from "./liveness.ts";
import { procTable, recordedStartMatches } from "./proc.ts";
import { notSlot } from "./project-slot.ts";
import { resolveProject } from "./project-key.ts";
import { repoAssociation, repoIdentity, storedRepoAssociations, type RepoAssociation } from "./repo-association.ts";
import { SCHEMA_VERSION } from "./store.ts";
import { NAME_RE } from "./envelope.ts";
import { identityClaim } from "./identity-control.ts";
import { appointedLeads, MAILBOX_LIFETIMES, mailboxKindKey, mailboxLifetime, parseMailboxKind, type MailboxKind, type MailboxLifetime } from "./node.ts";

export interface IdentityStatus {
  name: string;
  /** held: a live session holds it; idle: held by a quiet conversation of a shared provider process (claimable);
   *  available: claimable; unknown: the holder could not be verified; legacy: never leased; conflict: owner recovery. */
  state: "held" | "idle" | "available" | "unknown" | "legacy" | "conflict";
  /** Computed by the same function a claim uses (identity-availability.ts). */
  claimable: boolean;
  reason: string;
  role: string | null;
  description: string | null;
  /** Chosen with a role (register, launch config, rename): false for names an older version generated. */
  registered: boolean;
  /** Retired by identity prune (T209), or an ephemeral mailbox nobody holds (T1162): hidden from the default listing. */
  retired: boolean;
  /** T1162: persistent, ephemeral, or null when the lead or the owner has not set it (an appointed lead reads as persistent; a role never does). */
  lifetime: MailboxLifetime | null;
  /** T1162: the task an ephemeral mailbox was made for. */
  task: string | null;
  projects: string[];
  /** T330: the repository of the newest project folder (null when it is not in a repository or was never recorded). */
  repo?: Pick<RepoAssociation, "git_root" | "repo_root" | "remote_url" | "default_branch"> | null;
  unread: number;
  messages: number;
  last_activity: string | null;
  holder: { cli: string; session_id: string; pid: number } | null;
}

export function listIdentityStatus(home: string, options: { now?: number; inspect?: (pid: number) => ProcessEvidence;
  project?: string; releaseFor?: string; caller?: { cli: string; sessionId: string; pid?: number; providerPid?: number; canonicalHarness?: boolean }; includeRetired?: boolean;
  /** T1162: the view `identity list` prints: held, idle and persistent mailboxes; the dormant rest is counted in `hidden`.
   *  Without it every name that is not retired or ended is listed, as the callers that need the inventory expect. */
  current?: boolean;
  processTable?: () => Map<number, { ppid: number }> } = {}) {
  const { releaseFor } = options;
  if (releaseFor !== undefined && (!options.project || !NAME_RE.test(releaseFor) || options.includeRetired))
    throw Object.assign(new Error("release_for requires one mailbox name and a project without --all"), { code: "USAGE_ERROR" });
  // Filter before grouping deliveries, walking session keys and inspecting
  // processes. A release only needs one mailbox, even on a large shared host.
  const args = releaseFor ? [releaseFor] : [];
  const byName = releaseFor ? " WHERE name=?" : "";
  const byAgent = releaseFor ? " WHERE agent=?" : "";
  let proof: ReturnType<typeof identityClaim> = null;
  const path = join(home, "mbx.db"), now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15) throw new Error("invalid identity observation time");
  if (!existsSync(path)) throw Object.assign(new Error("mailbox is not initialized; run agentmbx setup"), { code: "NOT_FOUND" });
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  if (typeof config.host !== "string" || !config.host) throw new Error("mailbox host configuration is invalid");
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = new Map<string, IdentityStatus>(), leases: IdentityLease[] = [], conflicts = new Set<string>(), activityByName = new Map<string, LeaseActivity>();
  const sessionRows: SessionRow[] = [];
  const codexStore = new Map<string, string>();
  const providerByHolder = new Map<number, RecordedProvider>();
  // T656: server process start by pid, and the server pids each (cli, real session) binding names — read in the tx below.
  const serverStartByPid = new Map<number, string>();
  const sessionServer = new Map<string, Set<number>>();
  const inProject = new Set<string>(), retired = new Set<string>(), kinds = new Map<string, MailboxKind>();
  let leads = new Set<string>();
  let schema: number;
  const row = (name: string) => {
    let value = rows.get(name);
    if (!value) { value = { name, state: "legacy", claimable: true, reason: "ownership has not been established by a lease", role: null, description: null, registered: false, retired: false, lifetime: null, task: null,
      projects: [], repo: null, unread: 0, messages: 0, last_activity: null, holder: null }; rows.set(name, value); }
    return value;
  };
  const activity = (item: IdentityStatus, value: unknown) => {
    const time = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(time) && Math.abs(time) <= 8.64e15 && (!item.last_activity || time > Date.parse(item.last_activity))) item.last_activity = new Date(time).toISOString();
  };
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON; BEGIN");
    schema = db.prepare("PRAGMA user_version").get()!.user_version as number;
    if (schema > SCHEMA_VERSION) throw Object.assign(new Error(`mailbox schema ${schema} is newer than this runtime; update AgentMBX`), { code: "STALE_SERVER" });
    for (const r of db.prepare(`SELECT name,last_seen FROM agents WHERE host=?${releaseFor ? " AND name=?" : ""}`).all(config.host, ...args)) activity(row(r.name as string), r.last_seen);
    for (const r of db.prepare(`SELECT agent,COUNT(*) total,SUM(state<>'acked') unread,MAX(updated_at) activity FROM deliveries WHERE ${notSlot("agent")}${releaseFor ? " AND agent=?" : ""} GROUP BY agent`).all(...args)) {
      const item = row(r.agent as string); item.messages = Number(r.total); item.unread = Number(r.unread); activity(item, r.activity);
    }
    for (const r of db.prepare(`SELECT agent,MAX(updated_at) activity FROM sessions${byAgent} GROUP BY agent`).all(...args)) activity(row(r.agent as string), r.activity);
    for (const r of db.prepare("SELECT k FROM kv WHERE " + (releaseFor ? "k=?" : "k LIKE 'retired:%'")).all(...(releaseFor ? ["retired:" + releaseFor] : []))) {
      const name = (r.k as string).slice("retired:".length); retired.add(name);
      if (options.includeRetired) { const item = row(name); item.reason = "retired by identity prune; claiming it brings it back"; }
    }
    for (const r of db.prepare("SELECT k FROM kv WHERE " + (releaseFor ? "k=?" : "k LIKE 'identity-conflict:%'")).all(...(releaseFor ? ["identity-conflict:" + releaseFor] : []))) { const name = (r.k as string).slice("identity-conflict:".length); conflicts.add(name); row(name); }
    for (const r of db.prepare("SELECT k,v FROM kv WHERE " + (releaseFor ? "k=?" : "k LIKE 'lease-activity:%'")).all(...(releaseFor ? ["lease-activity:" + releaseFor] : []))) {
      const a = parseActivity(r.v as string); if (a) activityByName.set((r.k as string).slice(activityKey("").length), a);
    }
    for (const r of db.prepare("SELECT k,v FROM kv WHERE " + (releaseFor ? "k=?" : "k GLOB 'mailbox-kind:*'")).all(...(releaseFor ? [mailboxKindKey(releaseFor)] : []))) {
      const kind = parseMailboxKind(r.v as string); if (kind) kinds.set((r.k as string).slice(mailboxKindKey("").length), kind);
    }
    // Read before the connection closes: sameSessionProvider runs after this transaction (T440).
    if (options.caller) for (const r of db.prepare("SELECT k,v FROM kv WHERE k LIKE 'mcp-provider:%'").all()) {
      const suffix = (r.k as string).slice("mcp-provider:".length);
      const mcpPid = Number(suffix);
      const recorded = parseProviderRecord(r.v as string);
      if (Number.isSafeInteger(mcpPid) && mcpPid > 0 && recorded) providerByHolder.set(mcpPid, recorded);
    }
    // T656: read before the connection closes. A provisional mcp-<pid> caller (the MCP server's own in-memory id)
    // still names its identity when the lease row already carries the hook-bound real session: the binding's server
    // record (mcp-process:<key>) must name the lease holder for that exact (cli, session) row.
    if (options.caller?.sessionId.startsWith("mcp-")) for (const r of db.prepare(`SELECT cli,session_id,session_key FROM sessions WHERE session_key IS NOT NULL AND session_id NOT GLOB 'mcp-*'${releaseFor ? " AND agent=?" : ""}`).all(...args) as { cli: string; session_id: string; session_key: string }[]) {
      const kvRow = db.prepare("SELECT v FROM kv WHERE k=?").get(`mcp-process:${r.session_key}`) as { v: string } | undefined;
      let owner: { pid?: unknown; start?: unknown } | null = null;
      try { owner = kvRow ? JSON.parse(kvRow.v) : null; } catch { owner = null; }
      if (!owner || !Number.isSafeInteger(owner.pid) || typeof owner.start !== "string") continue;
      serverStartByPid.set(owner.pid as number, owner.start as string);
      const pair = `${r.cli}|${r.session_id}`;
      const set = sessionServer.get(pair) ?? new Set<number>();
      set.add(owner.pid as number);
      sessionServer.set(pair, set);
    }
    for (const r of db.prepare(`SELECT name,role FROM agents WHERE host=? AND role IS NOT NULL${releaseFor ? " AND name=?" : ""}`).all(config.host, ...args)) row(r.name as string).role = r.role as string;
    const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (has("project_leads") && has("lead_seats")) leads = appointedLeads(db, config.host); // T1162: read once for every row
    if (has("identities")) for (const r of db.prepare(`SELECT name,role,description FROM identities${byName}`).all(...args)) {
      const item = row(r.name as string); item.registered = true; item.role = r.role as string; item.description = (r.description as string | null) ?? item.description;
    }
    if (has("identity_projects")) {
      // T330: a project is the folder, every checkout of its CLEO project (T543), and every worktree or clone of its git
      // repository (the stored association, else the folder read now). Membership itself stays explicit (T538).
      const repos = storedRepoAssociations(db);
      const repoOf = (folder: string) => repos.get(folder) ?? repoAssociation(folder);
      const keyed = db.prepare("PRAGMA table_info(identity_projects)").all().some((c) => c.name === "project_key");
      const caller = options.project ? resolveProject(options.project) : null;
      const callerRepo = options.project ? repoIdentity(repoOf(options.project)) : null;
      for (const r of db.prepare(`SELECT name,project${keyed ? ",project_key" : ""} FROM identity_projects${byName} ORDER BY last_seen DESC`).all(...args)) {
        const item = row(r.name as string), folder = r.project as string;
        if (!item.projects.length) {
          const a = repoOf(folder);
          item.repo = a.git_root ? { git_root: a.git_root, repo_root: a.repo_root, remote_url: a.remote_url, default_branch: a.default_branch } : null;
        }
        item.projects.push(folder);
        if (options.project && (folder === options.project || (caller?.cleoId && r.project_key === caller.cleoId)
          || (callerRepo !== null && repoIdentity(repoOf(folder)) === callerRepo))) inProject.add(r.name as string);
      }
    }
    if (schema >= 2) leases.push(...db.prepare(`SELECT * FROM identity_leases${byName}`).all(...args) as unknown as IdentityLease[]);
    // Keep only the requested holders' homes. The rollout reads happen after closing this snapshot.
    if (leases.some(l => l.cli === "codex" && l.released_at === null)) {
      const homes = db.prepare(`SELECT k,v FROM kv JOIN identity_leases ON k=? || lower(session_id)
        WHERE cli='codex' AND released_at IS NULL${releaseFor ? " AND name=?" : ""}`);
      for (const r of homes.all(codexHomeKey(""), ...args)) codexStore.set(r.k as string, r.v as string);
    }
    if (releaseFor && options.project && inProject.has(releaseFor)) {
      const lease = leases.find(l => l.name === releaseFor && l.released_at === null);
      if (lease) proof = identityClaim(db, releaseFor, lease.token, lease.cli, lease.session_id, resolveProject(options.project).key);
    }
    for (const r of db.prepare(`SELECT agent,cli,session_id,pid,pid_start,updated_at FROM sessions${byAgent} ORDER BY updated_at DESC`).all(...args) as unknown as SessionRow[])
      sessionRows.push(r);
    db.exec("COMMIT");
  } finally { db.close(); }
  // Process discovery happens after releasing the read transaction. Listing is advisory;
  // a claim must recheck the current generation under its own write lock.
  const inspect = options.inspect ?? inspectLeaseProcess;
  // The provider process a same-session holder serves under (T383), read only for a lease of the caller's own session.
  // T656: a provisional mcp-<pid> caller still matches when the lease carries the hook-bound real session whose
  // binding names this holder (lease session adopted at the kimi hook bind).
  const namesCallerSession = (lease: IdentityLease, caller: { cli: string; sessionId: string }): boolean => {
    if (lease.session_id === caller.sessionId) return true;
    if (!caller.sessionId.startsWith("mcp-")) return false;
    const serverStart = serverStartByPid.get(lease.holder_pid);
    // The kv start is procStart format, the lease start is ps-utc: compare epoch-wise (T337 pattern).
    return serverStart !== undefined && lease.holder_start !== null && recordedStartMatches(lease.holder_start, serverStart)
      && (sessionServer.get(`${lease.cli}|${lease.session_id}`)?.has(lease.holder_pid) ?? false);
  };
  const sameSessionProvider = (lease: IdentityLease, caller: { cli: string; sessionId: string; providerPid?: number; canonicalHarness?: boolean }) => {
    if (lease.cli !== caller.cli || !namesCallerSession(lease, caller)) return {};
    const recorded = providerByHolder.get(lease.holder_pid) ?? null;
    let evidence: ProcessEvidence | null = null;
    if (recorded) { try { evidence = inspect(recorded.pid); } catch { evidence = { alive: null, start: null }; } }
    return holderProviderView((options.processTable ?? procTable)(), lease.holder_pid, caller.providerPid, recorded, evidence, caller.canonicalHarness);
  };
  // T699: one liveness answer for the whole inventory, from this snapshot: the caller's own lease is held by it,
  // every other name gets the shared answer (a released lease whose session still runs is idle, not held or absent).
  const evidenceByPid = new Map<number, ProcessEvidence>();
  for (const lease of leases) {
    if (lease.released_at !== null || now - lease.heartbeat_at >= lease.idle_ttl) continue;
    try { evidenceByPid.set(lease.holder_pid, inspect(lease.holder_pid)); } catch { /* failed inspection is unknown */ }
  }
  const evidenceOf = (pid: number): ProcessEvidence => evidenceByPid.get(pid) ?? { alive: null, start: null };
  // The caller's own lease (its MCP server is the holder process) is simply held by it: not "an older process of this
  // same session", and not something it should claim again (T316).
  // A shared transport (Codex, OpenCode) serves many conversations from one process, so the process alone is not the
  // caller: the lease must also name this conversation's session.
  const ownLease = (lease: IdentityLease): boolean => options.caller?.pid !== undefined && lease.released_at === null
    && lease.holder_pid === options.caller.pid && lease.cli === options.caller.cli && namesCallerSession(lease, options.caller)
    && evidenceOf(lease.holder_pid).alive !== false;
  const callerLease = options.caller ? leases.find((l) => l.cli === options.caller!.cli && namesCallerSession(l, options.caller!)) : undefined;
  // T709: the provider view reads the process table (ps on macOS). An own lease is answered without it, as before T699,
  // so a steady-state tool call spawns nothing.
  const caller = options.caller ? { ...options.caller, ...(callerLease && !ownLease(callerLease) ? sameSessionProvider(callerLease, options.caller) : {}) } : undefined;
  const liveness = livenessSnapshot({
    names: leases.map((l) => l.name), leases, sessions: sessionRows, now, homes: { codexStore },
    activity: (name) => activityByName.get(name) ?? null, conflicts, evidence: evidenceOf,
    ...(caller ? { caller } : {}), scope: home,
  });
  for (const lease of leases) {
    const item = row(lease.name); activity(item, lease.heartbeat_at); activity(item, lease.released_at);
    const a: AgentLiveness = ownLease(lease) ? { state: "live", claimable: false, reason: "held by this session" }
      : liveness.get(lease.name) ?? { state: "offline", claimable: true, reason: "no session has held it under a lease" };
    item.state = a.state === "live" ? (a.claimable ? "idle" : "held") : a.state === "idle" ? "idle" : a.state === "unknown" ? "unknown" : a.state === "conflict" ? "conflict" : "available";
    item.claimable = a.claimable;
    item.reason = a.reason;
    item.holder = { cli: lease.cli, session_id: lease.session_id, pid: lease.holder_pid };
    // T1162: a released ephemeral mailbox has left, even while the session that held it still runs (T699 reads that as idle).
    // Only what the listing shows changes: claimable stays the answer a claim gets.
    if (lease.released_at !== null && kinds.get(lease.name)?.lifetime === "ephemeral" && item.state !== "held") {
      item.state = "available"; item.reason = `ephemeral mailbox, released: ${a.reason}`;
    }
  }
  for (const name of conflicts) { const item = row(name); item.state = "conflict"; item.claimable = false; item.reason = "historical ownership requires explicit recovery"; }
  for (const item of rows.values()) {
    // T1162: lifetime, role and task. A mailbox without a record keeps its registered role and reads as not set.
    const kind = kinds.get(item.name);
    item.role = kind?.role ?? item.role; item.lifetime = mailboxLifetime(kind, leads.has(item.name)); item.task = kind?.task ?? null;
    // An ephemeral mailbox nobody holds (released, its holder dead, or not started yet) is out of the listing at once.
    item.retired = retired.has(item.name) || (item.lifetime === "ephemeral" && (item.state === "available" || item.state === "legacy"));
  }
  // Retired mailboxes (identity prune, T209) and ephemeral ones nobody holds leave listings unless asked for, and are counted;
  // their history is still in the store. The current view also leaves out every dormant name that is not persistent. A lookup
  // by name (release_for) is never narrowed.
  const dormant = (i: IdentityStatus) => !!options.current && !releaseFor && (i.state === "available" || i.state === "legacy") && i.lifetime !== "persistent";
  const scoped = [...rows.values()].filter(i => (!options.project || inProject.has(i.name)) && (!releaseFor || i.name === releaseFor)).sort((a, b) => a.name.localeCompare(b.name));
  const identities = scoped.filter(i => options.includeRetired || i.state === "held" || !(i.retired || dormant(i)));
  const left = scoped.filter(i => !identities.includes(i));
  const selected = identities[0];
  return { host: config.host as string, schema_version: schema, observed_at: new Date(now).toISOString(), advisory: true,
    ...(options.project ? { project: options.project } : {}),
    // hidden_with_unread: how many of the mailboxes left out hold unread mail, so no unread mail drops out of sight unnoticed.
    // hidden_retired: those of them that identity prune retired; a claim or an undo brings them back.
    mailbox_lifetimes: MAILBOX_LIFETIMES, hidden: left.length, hidden_with_unread: left.filter(i => i.unread > 0).length, hidden_retired: left.filter(i => retired.has(i.name)).length,
    ...(releaseFor && { release_request_id: true, release_proof: selected?.state === "held" && !selected.retired && selected.registered ? proof : null }),
    identities };
}

/**
 * T779: the name to suggest when registering. The <project>-<role> shape is advice, not a rule (only auto-generated and
 * reserved names are refused). When two or more of the project's identities share a prefix (axiom-lead, axiom-qa), that
 * prefix wins over the directory name (axiom-app); otherwise the directory name, else the bare placeholder.
 */
export function suggestedIdentityName(project: string | null | undefined, names: readonly string[] = []): string {
  const counts = new Map<string, number>();
  for (const n of names) { const i = n.indexOf("-"); if (i > 0) counts.set(n.slice(0, i), (counts.get(n.slice(0, i)) ?? 0) + 1); }
  const shared = [...counts].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  const base = shared ?? project?.split(/[/\\]/).filter(Boolean).at(-1);
  return base ? `${base}-<role>` : "<project>-<role>";
}

/** Unbound session-start text (T328). Claimable rows for this directory only, at most `rows` (five, T1026): name, role, last activity, unread. */
export function formatUnboundStart(home: string, project: string | null | undefined, rows = 5): string {
  const head = "This session has no mailbox identity yet.";
  const stay = "The session stays unbound until you claim or register. Never invent a random name.";
  let identities: IdentityStatus[] = [], listed = true;
  if (project) { try { identities = listIdentityStatus(home, { project }).identities; } catch { listed = false; } }
  const suggest = suggestedIdentityName(project, identities.map(i => i.name));
  const claim = `Claim one with mbx_identity {"action":"claim","name":"<name>"}`;
  const register = `or register a new one with mbx_identity {"action":"register","name":"${suggest}","role":"<role>"}`;
  const actions = `${claim} ${register}. ${stay}`;
  if (!project) return `${head} No mailboxes for this directory. ${actions}`;
  if (!listed) return `${head} Mailboxes for this directory could not be listed. ${actions}`;
  const claimable = identities.filter(i => i.claimable);
  if (!identities.length) return `${head} No mailboxes for this directory. ${actions}`;
  if (!claimable.length) return `${head} No claimable mailboxes for this directory. ${actions}`;
  if (!rows) return `${head} ${claimable.length} claimable: mbx_identity list. Claim: mbx_identity {"action":"claim","name":"<name>"}; register: mbx_identity {"action":"register","name":"${suggest}","role":"<role>"}. Never invent a random name.`;
  const shown = claimable.slice(0, rows);
  const lines = shown.map(i => `${i.name} role=${i.role ?? "unregistered"} last=${i.last_activity ?? "none"} unread=${i.unread}`);
  const more = claimable.length > shown.length ? `\n+${claimable.length - shown.length} more: mbx_identity list` : "";
  return `${head}\n${lines.join("\n")}${more}\n${actions}`;
}
