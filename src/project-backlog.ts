// T982: a count of current work, never a walk through receipt history or message bodies.
import { hasHeldScope } from "./identity-leases.ts";
import { isLead } from "./lead-record.ts";
import type { MbxNode } from "./node.ts";
import { resolveProject } from "./project-key.ts";
import { projectMailboxByKey } from "./project-mailbox.ts";
import { SLOT_GLOB } from "./project-slot.ts";
import { LIVE_DELIVERY_SQL, REPLY_EXPIRED_SQL, REPLY_RESOLVED_SQL } from "./store.ts";
import { surfacedKey } from "./stranded.ts";

export interface ProjectBacklog {
  project: string;
  deliveries: number;
  messages: number;
  urgent: number;
  unknownScope: number;
  /** Originals covered by an outstanding office digest's watermark, not proof of reading. Lead only. */
  digestCovered: number | null;
}

/** One row per outstanding (message, recipient). Stamps outrank bindings. Unstamped mail
 * to a shared recipient counts only as ambiguous. Private office mail has its own view. */
export function projectBacklog(node: MbxNode, caller: string, project: string, now = Date.now()): ProjectBacklog {
  const id = resolveProject(project);
  const office = hasHeldScope(node.store, caller) && isLead(node, caller, project)
    ? projectMailboxByKey(node.store, id.key)?.slot ?? null : null;
  // T927 normally binds the one reader. Here it is the recipient of each delivery.
  const resolved = REPLY_RESOLVED_SQL.replace("r.from_addr=?", "r.from_addr=(d.agent || '@' || $host)");
  const expired = REPLY_EXPIRED_SQL.replace("?", "$now");
  // T985: CASE short-circuits. Do not probe each foreign delivery's source,
  // archive, office recipients and replies before testing project membership.
  const inProject = `CASE
    WHEN stamp IS NOT NULL THEN stamp IN ($key,$git)
    WHEN folder IS NOT NULL THEN folder=$folder OR EXISTS (
      SELECT 1 FROM identity_projects b WHERE b.name=d.agent
        AND b.project=json_extract(m.envelope,'$.meta.project') AND b.project_key=$key)
    ELSE EXISTS (SELECT 1 FROM identity_projects b WHERE b.name=d.agent AND coalesce(b.project_key,b.project) IN ($key,$folder))
  END`;
  const row = node.store.db.prepare(`WITH pending AS (
    SELECT d.msg_id, d.agent, m.kind, json_extract(m.envelope,'$.needs_reply') AS needs_reply,
      json_extract(m.envelope,'$.meta.project_key') AS stamp, json_extract(m.envelope,'$.meta.project') AS folder
    FROM deliveries d INDEXED BY deliveries_pending CROSS JOIN messages m ON m.id=d.msg_id
    WHERE d.state <> 'acked' AND d.state IN ('queued','delivered','notified','read')
      AND d.agent <> 'owner' AND d.agent NOT GLOB '${SLOT_GLOB}'
      AND CASE WHEN ${inProject} THEN ${LIVE_DELIVERY_SQL}
        AND NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.msg_id=d.msg_id AND x.agent GLOB '${SLOT_GLOB}' AND x.agent IS NOT $office)
        AND (coalesce(needs_reply,0)=0 OR NOT (${resolved} OR ${expired})) END
  ), scoped AS (
    SELECT p.*, EXISTS (SELECT 1 FROM identity_projects b WHERE b.name=p.agent
      AND coalesce(b.project_key,b.project) NOT IN ($key,$folder)) AS shared
    FROM pending p
  ), work AS MATERIALIZED (
    SELECT msg_id, agent, shared, (stamp IS NULL AND folder IS NULL AND shared) AS ambiguous,
      (kind='alert' OR needs_reply=1) AS urgent FROM scoped
  )
  SELECT count(*) FILTER (WHERE NOT ambiguous) deliveries, count(DISTINCT msg_id) FILTER (WHERE NOT ambiguous) messages,
    count(*) FILTER (WHERE NOT ambiguous AND urgent) urgent, count(*) FILTER (WHERE ambiguous) unknownScope,
    CASE WHEN $office IS NOT NULL THEN count(*) FILTER (WHERE NOT shared AND EXISTS (
      SELECT 1 FROM kv k JOIN deliveries o ON o.agent=$office AND o.msg_id=json_extract(k.v,'$.digest')
      WHERE k.k=$prefix||work.agent AND json_valid(k.v) AND json_extract(k.v,'$.newest')>=work.msg_id
        AND o.state<>'acked' AND NOT EXISTS (SELECT 1 FROM delivery_archive a WHERE a.agent=o.agent AND a.msg_id=o.msg_id)
    )) END digestCovered FROM work`).get({
      $key: id.key, $git: id.gitKey ?? null, $folder: project, $office: office,
      $prefix: surfacedKey(""), $host: node.host, $now: new Date(now).toISOString(),
    }) as unknown as Omit<ProjectBacklog, "project">;
  return { project, ...row };
}

export const backlogLine = (v: ProjectBacklog): string =>
  `Unresolved deliveries ${v.deliveries}, unique messages ${v.messages}, urgent deliveries ${v.urgent}, unknown scope ${v.unknownScope}.`
  + (v.digestCovered === null ? "" : ` ${v.digestCovered} covered by pending office digests.`);
