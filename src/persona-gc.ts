// T841: finished worker personas close themselves. An Orca or cleo worker persona (t14xxx-worker, -reviewer) outlives its task:
// its session ends, its name stays a project member and any mail it never read is surfaced to the lead office (T835/T840) for
// good. Once a member persona has had no holder and no activity for the configured days, and the lead office has already been
// shown everything still unread in it, the daemon closes it through the journaled T595 cutover under the project's signed mode
// (authority "home", like succession): new mail to it is refused with a reason naming the project office, accepted mail and
// history stay, and `agentmbx lead inbox reopen` undoes it; so does the persona's next claim (T842). The same close is the on-demand API a merge sweep calls for one
// persona: agentmbx lead inbox close <persona> --project <dir> --apply.
// Never closed: the owner, project offices, any name a lead record names, a persona with a live or unknown holder (the cutover's
// own liveness boundary), a mailbox in more than one project, and a project whose mode needs the owner (strict or unsigned).
import type { MbxNode } from "./node.ts";
import type { ProcessEvidence } from "./identity-leases.ts";
import { mailboxActivity } from "./identity-cleanup.ts";
import { applyCutover, closedKey, planCutover } from "./project-inbox.ts";
import { projectKeysOf, projectMailboxByKey } from "./project-mailbox.ts";
import { isSlotName } from "./project-slot.ts";
import { surfacedKey } from "./stranded.ts";

export const PERSONA_CLOSE_DAYS = 14;
const DAYS_KEY = "persona-close-days";
const LAST_RUN_KEY = "persona-close-last-run";
const RUN_EVERY_MS = 3_600_000;

/** Configured idle days before a member persona closes; 0 turns the sweep off. */
export function personaCloseDays(node: MbxNode): number {
  const v = Number(node.store.get(DAYS_KEY) ?? PERSONA_CLOSE_DAYS);
  return Number.isFinite(v) && v >= 0 ? v : PERSONA_CLOSE_DAYS;
}

export interface ClosedPersona { name: string; project: string; unread: number; idle_days: number; cutover: string }

/** One sweep: close idle member personas of projects homed here. Runs at most hourly unless `force`. */
export function closeIdlePersonas(node: MbxNode, now = Date.now(), o: { force?: boolean; inspect?: (pid: number) => ProcessEvidence } = {}): ClosedPersona[] {
  const days = personaCloseDays(node);
  if (!days) return [];
  if (!o.force && now - Number(node.store.get(LAST_RUN_KEY) ?? 0) < RUN_EVERY_MS) return [];
  node.store.set(LAST_RUN_KEY, String(now));
  const db = node.store.db, cutoff = now - days * 86_400_000;
  // v1 lead records and v2 seat records (succession appointments) alike: anyone ever named lead stays open.
  const leads = new Set((db.prepare("SELECT json_extract(record,'$.agent') a FROM project_leads UNION SELECT json_extract(record,'$.agent') FROM lead_seats WHERE record IS NOT NULL").all() as { a: string | null }[]).map((r) => r.a));
  const names = (db.prepare("SELECT DISTINCT name FROM identity_projects ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const out: ClosedPersona[] = [];
  for (const name of names) {
    try {
      if (name === "owner" || isSlotName(name) || leads.has(name) || node.store.get(closedKey(name)) !== undefined) continue;
      const keys = projectKeysOf(node.store, name);
      if (keys.length !== 1) continue;
      const box = projectMailboxByKey(node.store, keys[0]!);
      if (!box || box.home_host !== node.host || !box.folder) continue;
      const { stats, last } = mailboxActivity(node, name);
      if (last === null || last > cutoff) continue;
      if (Number(stats.unacked)) { // T927: archived but unacked mail still counts here: closing must hide nothing
        // The lead office must already have been shown everything still unread here (T840 digest), so closing hides nothing new.
        const newest = (db.prepare("SELECT MAX(msg_id) id FROM deliveries WHERE agent=? AND state<>'acked'").get(name) as { id: string }).id;
        const shown = (() => { try { return (JSON.parse(node.store.get(surfacedKey(name)) ?? "null") as { newest?: string } | null)?.newest; } catch { return undefined; } })();
        if (shown !== newest) continue;
      }
      const { plan, decision } = planCutover(node, { project: box.folder, op: "close", source: name, now: new Date(now), inspect: o.inspect });
      if (plan.preview.blocked.length || decision.approval !== "mode") continue;
      const r = applyCutover(node, plan, { kind: "home" }, { now: new Date(now), inspect: o.inspect });
      if (r.step !== "finalized") continue;
      node.store.audit("persona.closed", { name, project: box.key, unread: Number(stats.unacked), idle_days: Math.floor((now - last) / 86_400_000), cutover: r.id, by: "daemon" });
      out.push({ name, project: box.key, unread: Number(stats.unacked), idle_days: Math.floor((now - last) / 86_400_000), cutover: r.id });
    } catch { /* one persona never stops the sweep; the next run retries it */ }
  }
  return out;
}
