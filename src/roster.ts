// The live agent roster behind `mbx_agents` (T496). One answer to "who can I reach, and are they really there?":
//   - state comes from verified holder process evidence, the same function a claim uses (listIdentityStatus ->
//     identityAvailability), never from last_seen;
//   - each row says its role, the harness that holds it, its projects and which projects it leads;
//   - the default view is the session's project plus the leads of other projects, plus any live or idle persona whose
//     verified session works in this folder (`seen_here`: visibility only, never a membership write, T538);
//     project "*" lists every project;
//   - retired and generated names are left out unless a session holds them (or all:true).
// Rows are built from an explicit field list. IdentityStatus carries unread and message counts; they never reach a
// roster row (T308 AC2). A paired-host row stays `remote` unless a signed directory stored a verified state (T546).
import { basename } from "node:path";
import { FLEET_SOURCE, fleetRead } from "./fleet.ts";
import type { MbxNode } from "./node.ts";
import { listIdentityStatus, type IdentityStatus } from "./identity-status.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
import { activeLeads, projectLeadView, type LeadRecord } from "./lead-record.ts";
import { cwdInProject } from "./probe.ts";
import { AGENTS_V1_SCHEMA, type AgentsV1, type AgentsV1Row, type AgentState } from "./status-schema.ts";
import { rosterSource } from "./peer-directory.ts";
import { notSlot } from "./project-slot.ts";
import { ARCHIVED_DELIVERY_SQL } from "./store.ts";

/** Untaken work mail per agent (T801): woken by a session wake but unread past wake.ts UNTAKEN_AFTER_MS. T927: archived copies are retired, not stuck. */
function untakenCounts(node: MbxNode): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of node.store.db.prepare(`SELECT d.agent, COUNT(*) AS n FROM deliveries d WHERE d.state='notified' AND d.note='untaken' AND ${notSlot("d.agent")} AND NOT ${ARCHIVED_DELIVERY_SQL} GROUP BY d.agent`).all() as { agent: string; n: number }[]) m.set(r.agent, r.n);
  return m;
}

export interface RosterOptions {
  /** The calling session's project folder (projectOf(cwd)); undefined for the home folder or `/`. */
  project?: string;
  /** The `project` argument of the tool: `"*"` or the session's own folder. Anything else is refused. */
  ask?: string;
  /** List retired and generated names too. */
  all?: boolean;
  /** The calling session's own persona, when it holds one. */
  self?: string | null;
  /** Passed to listIdentityStatus so the caller's own lease reads as held by this session. */
  caller?: { cli: string; sessionId: string; pid?: number; providerPid?: number; canonicalHarness?: boolean };
  now?: number;
  /** Test seams, as in listIdentityStatus. */
  inspect?: (pid: number) => ProcessEvidence;
  processTable?: () => Map<number, { ppid: number }>;
}

const STATE_ORDER: Record<AgentState, number> = { live: 0, idle: 1, unknown: 2, offline: 3, remote: 4 };

/** held -> live, idle -> idle, unknown -> unknown; available, legacy and conflict -> offline (a conflict needs the owner). */
const stateOf = (s: IdentityStatus["state"]): AgentState =>
  s === "held" ? "live" : s === "idle" ? "idle" : s === "unknown" ? "unknown" : "offline";

const scopeError = (project: string | undefined) =>
  Object.assign(new Error(project
    ? `a session lists its own project (${project}) or "*"`
    : `this session works in no project folder (home or /): only project "*" can be listed`), { code: "PROJECT_SCOPE" });

export function buildRoster(node: MbxNode, o: RosterOptions = {}): AgentsV1 {
  const now = o.now ?? Date.now();
  if (o.ask !== undefined && o.ask !== "*" && o.ask !== o.project) throw scopeError(o.project);
  const everyProject = o.ask === "*";
  const status = listIdentityStatus(node.home, { now, includeRetired: true, ...(o.caller ? { caller: o.caller } : {}),
    ...(o.inspect ? { inspect: o.inspect } : {}), ...(o.processTable ? { processTable: o.processTable } : {}) });
  const directory = node.agents();
  const here = new Map(directory.filter((a) => a.host === node.host).map((a) => [a.name, a]));
  const leads = activeLeads(node, new Date(now));
  const ledBy = (name: string, host: string): string[] => leads.filter((l) => l.agent === name && l.host === host).map((l) => l.project).sort();
  // The cwd of a holder's live session binding row, the same evidence `agentmbx probe` uses for "works in this project" (T445).
  const sessionCwd = (h: { cli: string; session_id: string }): string | null => {
    const r = node.store.db.prepare("SELECT cwd FROM sessions WHERE cli=? AND session_id=? ORDER BY updated_at DESC LIMIT 1")
      .get(h.cli, h.session_id) as { cwd: string | null } | undefined;
    return r?.cwd ?? null;
  };
  // This host only (T497). A paired host's row does not carry task or lane.
  const sessionPresence = (h: { cli: string; session_id: string }): { task: string | null; lane: string | null } => {
    const r = node.store.db.prepare("SELECT task, lane FROM sessions WHERE cli=? AND session_id=? ORDER BY updated_at DESC LIMIT 1")
      .get(h.cli, h.session_id) as { task: string | null; lane: string | null } | undefined;
    return { task: r?.task ?? null, lane: r?.lane ?? null };
  };

  const untaken = untakenCounts(node); // T801: live rows say when woken work mail went untaken
  const rows: AgentsV1Row[] = status.identities.map((i) => {
    const a = here.get(i.name), held = i.state === "held" || i.state === "idle";
    // Visibility only (T538 stands): a live or idle holder whose verified session binding works in this folder is shown even
    // though it is not a member. Nothing is written to identity_projects, and an offline persona that once ran here is not shown.
    const seenHere = !!o.project && held && !!i.holder && !(!!o.self && o.self === i.name) && !i.projects.includes(o.project)
      && cwdInProject(sessionCwd(i.holder), o.project);
    const presence = held && i.holder ? sessionPresence(i.holder) : { task: null, lane: null };
    return {
      name: i.name, host: node.host, address: `${i.name}@${node.host}`,
      state: stateOf(i.state),
      reason: held && untaken.get(i.name) ? `${i.reason}; ${untaken.get(i.name)} woken work message(s) untaken for over 15 min: the session may be stuck` : i.reason,
      role: i.role ?? a?.role ?? null, description: i.description ?? a?.description ?? null,
      registered: i.registered, retired: i.retired,
      harness: held && i.holder ? i.holder.cli : null, cli: a?.cli ?? null,
      projects: [...i.projects].sort(), lead_of: ledBy(i.name, node.host),
      self: !!o.self && o.self === i.name, seen_here: seenHere, last_seen: a?.last_seen ?? i.last_activity,
      ...(presence.task != null ? { task: presence.task } : {}),
      ...(presence.lane != null ? { lane: presence.lane } : {}),
    };
  });
  const remoteRow = (name: string, host: string, a?: { role: string | null; cli: string | null; description: string | null; last_seen: string | null; state?: AgentState | null; harness?: string | null; project_keys?: string[] | null }): AgentsV1Row => {
    const verified = a?.state && a.state !== "remote" ? a.state : null;
    const state: AgentState = verified ?? "remote";
    const harness = (state === "live" || state === "idle") && a?.harness ? a.harness : null;
    return {
      name, host, address: `${name}@${host}`, state,
      reason: `${verified ? `verified by paired host ${host}` : `listed by paired host ${host}; this host cannot verify whether it is running`} (${rosterSource(node, host)})`,
      role: a?.role ?? null, description: a?.description ?? null, registered: null, retired: null,
      harness, cli: a?.cli ?? null, projects: [], lead_of: ledBy(name, host), self: false, seen_here: false, last_seen: a?.last_seen ?? null,
      ...(verified ? { project_keys: a?.project_keys ?? [] } : {}),
    };
  };
  for (const a of directory) if (a.host !== node.host) rows.push(remoteRow(a.name, a.host, a));
  // T791: agents on hosts this one cannot reach directly (relay-only, cloud-only) come from the owner's cloud fleet view.
  // Display only: the row says where it came from and how old it is, and is never verified or used as authority.
  const fleet = fleetRead((k) => node.store.get(k), now);
  if (fleet) for (const h of fleet.hosts) {
    if (h.host === node.host) continue;
    for (const a of h.agents) {
      if (rows.some((r) => r.name === a.name && r.host === h.host)) continue;
      rows.push({ name: a.name, host: h.host, address: a.address, state: "remote",
        reason: `from the ${FLEET_SOURCE} (${h.health}, host ${h.state}, as of ${fleet.as_of}); this host cannot verify it`,
        role: a.role, description: null, registered: null, retired: null, harness: null, cli: a.cli, projects: [], lead_of: ledBy(a.name, h.host),
        self: false, seen_here: false, last_seen: h.last_sync_at });
    }
  }
  // A designated lead is always listed, even when its mailbox has no row yet or lives on a host we only know by its record.
  for (const l of leads as LeadRecord[]) {
    if (rows.some((r) => r.name === l.agent && r.host === l.host)) continue;
    if (l.host !== node.host) { rows.push(remoteRow(l.agent, l.host)); continue; }
    rows.push({ name: l.agent, host: node.host, address: `${l.agent}@${node.host}`, state: "offline",
      reason: "designated lead; no mailbox activity recorded on this host", role: null, description: null, registered: false, retired: false,
      harness: null, cli: null, projects: [], lead_of: ledBy(l.agent, node.host), self: !!o.self && o.self === l.agent, seen_here: false, last_seen: null });
  }

  const local = (r: AgentsV1Row) => r.host === node.host;
  const inScope = (r: AgentsV1Row) => everyProject || r.self || r.lead_of.length > 0
    || (local(r) && !!o.project && (r.projects.includes(o.project) || r.seen_here));
  // Retired and generated names stay out unless something holds them or they are a designated lead or the caller.
  // `unknown` counts as held: a holder exists and may be live.
  const hiddenByDefault = (r: AgentsV1Row) => local(r) && (r.retired === true || r.registered === false)
    && r.state !== "live" && r.state !== "idle" && r.state !== "unknown" && r.lead_of.length === 0 && !r.self;
  const scoped = rows.filter(inScope);
  const hidden = o.all ? 0 : scoped.filter(hiddenByDefault).length;
  const shown = (o.all ? scoped : scoped.filter((r) => !hiddenByDefault(r)))
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || Number(b.lead_of.length > 0) - Number(a.lead_of.length > 0)
      || a.name.localeCompare(b.name) || a.host.localeCompare(b.host));

  const lead = projectLeadView(node, o.project, new Date(now));
  return {
    schema: AGENTS_V1_SCHEMA, host: node.host, observed_at: new Date(now).toISOString(),
    scope: { project: o.project ?? null, all_projects: everyProject, include_hidden: !!o.all, hidden },
    lead: lead.address && lead.exp ? { address: lead.address, exp: lead.exp } : null,
    agents: shown,
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 200);

/** The text form `mbx_agents` prints: one line per persona, then this project's lead and what was left out. */
export function rosterText(r: AgentsV1): string {
  const lines = r.agents.map((a) => {
    const led = a.lead_of.length ? `  LEAD of ${a.lead_of.map((p) => basename(p) || p).join(", ")}` : "";
    const cli = a.harness ?? a.cli;
    // T699: an idle row now also covers a released lease whose session still runs; its reason is the point.
    const reason = a.state === "idle" || a.state === "unknown" ? `  reason: ${oneLine(a.reason)}` : "";
    return `${a.address}  ${a.state}${led}${a.self ? "  (you)" : ""}${a.seen_here ? "  seen here (not a member)" : ""}${a.role ? `  role:${a.role}` : ""}${a.task ? `  task:${a.task}` : ""}${a.lane ? `  lane:${a.lane}` : ""}${cli ? `  (${cli})` : ""}`
      + `  last seen ${a.last_seen ?? "never"}${a.description ? `  — ${oneLine(a.description)}` : ""}${reason}`;
  });
  const leadLine = !r.scope.project ? "lead: no project" : r.lead ? `lead: ${r.lead.address} until ${r.lead.exp}` : "lead: none";
  const hidden = r.scope.hidden ? `\n${r.scope.hidden} retired or generated name(s) hidden; pass all:true to list them.` : "";
  const scope = r.scope.all_projects ? "all projects" : r.scope.project ? `project ${r.scope.project}, plus the leads of other projects` : "the leads of other projects";
  return `${lines.join("\n") || "No agents in scope."}\n${leadLine}${hidden}\n(scope: ${scope}; pass project:"*" for every project)`;
}
