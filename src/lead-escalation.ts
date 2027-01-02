// T596 (T588 S6): progressive no-lead, stale-lead and backlog escalation through ONE tunable list (lead-seat.ts
// LEAD_ESCALATION_DEFAULT: 600 s notice, 1800 s reassign, 3600 s owner; an owner-signed mode record may override it, inherited
// global -> project exactly like the mode). It adds no timer, registry or notification system of its own:
// - the clock is T593 liveness (the last usable heartbeat), the seat's own expiry, or the oldest unread office copy;
// - the 1800 s ranked replacement is T594 runLeadSuccession (it reads the same list); the work forwarding is a T595 transfer
//   cutover of the former lead's project inbox to the office, under the same mode gate and boundaries (a held source never moves);
// - every notice is ordinary mbx mail from `mbx` with a T735 idempotency key, so a crash between send and bookkeeping never sends
//   twice, and the T491 urgent-copy notices for an office coalesce into the open episode.
// An episode is one contiguous problem of one project (reason, head epoch, holder generation): each rung fires once per episode,
// recovery closes it, and a new head or holder starts a new one (no inherited timer). Budgets cap flapping: at most one notice per
// 15 minutes and three per day per project and channel. Detection reads metadata only (counts, kinds, times, needs_reply), never a body.
import { createHash } from "node:crypto";
import type { MbxNode } from "./node.ts";
import { ARCHIVED_DELIVERY_SQL, LIVE_DELIVERY_SQL } from "./store.ts";
import { escalationLadder, leadState, LEAD_STALE_MS, provenDead, type EscalationLadder, type LeadState, type LivenessProbe } from "./lead-seat.ts";
import { passProbe, successionCandidates } from "./lead-succession.ts";
import { processGone } from "./identity-leases.ts";
import { applyCutover, cutoverSummary, membersOf, planCutover } from "./project-inbox.ts";
import { projectLabel, projectMailboxByKey, reservedByProjectMailbox, type ProjectMailbox } from "./project-mailbox.ts";
import { resolveProject } from "./project-key.ts";
import { isSlotName } from "./project-slot.ts";
import { readControls, runAutoResponse } from "./lead-controls.ts";

export const RUNGS = ["notice", "reassign", "owner"] as const;
export type Rung = (typeof RUNGS)[number];
export type EpisodeReason = "stale" | "vacant" | "backlog";
/** Notification budget per project and channel (members, lead, owner, urgent): one per 15 minutes, three per UTC day. */
export const NOTICE_GAP_MS = 15 * 60_000;
export const NOTICES_PER_DAY = 3;
/** T1179: a forwarded copy that asks for nothing stops escalating this long after it reached the office. */
export const OLD_COPY_MS = 7 * 86_400_000;
/** Owner digests (balanced successes, strict approval requests) go out at most this often; requests are not held back by it. */
export const DIGEST_GAP_MS = 15 * 60_000;
const FROM = "mbx";
const iso = (ms: number) => new Date(ms).toISOString();
const episodeKey = (key: string) => `lead-episode:${key}`;
const RUNG_FIELD: Record<Rung, keyof EscalationLadder> = { notice: "notice_s", reassign: "reassign_s", owner: "owner_s" };

export interface Episode {
  id: string; key: string; project: string; reason: EpisodeReason;
  /** Identity: a different head epoch or holder generation is a new episode, never the old timer. */
  epoch: number; holder: string | null;
  since: string; opened_at: string;
  /** due: claimed and not yet confirmed sent (retried on the next pass, deduplicated by its idempotency key). */
  rungs: Partial<Record<Rung, { at: string; outcome: string }>>;
  /** The first T491 urgent copy of this episode already reached the owner; later ones coalesce here. */
  urgent_at?: string;
  urgent_coalesced?: number;
}

export interface OfficeBacklog {
  /** Unacked original requests in the office (read or not): direct, routed (sent to an alias or old name: still the only live
   *  copy) or of unknown source (never inferred). */
  pending: number;
  /** Original copies nobody has opened (queued, delivered, notified). */
  unread: number;
  needs_reply: number;
  alerts: number;
  oldest_unread_at: string | null;
  oldest_pending_at: string | null;
  /** T970: forwarded and owner-transferred copies (imported backlog), counted apart from the original requests.
   *  T1173: only unread copies without another live original or evidence of handling at the source escalate.
   *  Their clock starts at the forward time. Read and answered copies stay visible in the office.
   *  T1179: `old` copies would escalate too, but ask for nothing and came more than OLD_COPY_MS ago. They are only counted. */
  copies: { pending: number; unread: number; escalating: number; old: number; oldest_unread_at: string | null };
}

/** T972: when the backlog clock started: the oldest unread original or escalating forwarded copy (null: nothing unread waits). */
export const backlogSince = (b: OfficeBacklog | null): string | null => {
  const t = [b?.oldest_unread_at, b?.copies.oldest_unread_at].filter((x): x is string => !!x).sort();
  return t[0] ?? null;
};
/** Original requests and forwarded copies that still need escalation. */
export const backlogPending = (b: OfficeBacklog | null): number => b ? b.pending + b.copies.escalating : 0;
/** T972: the same predicate for another copy aliased `o` of the message: a live delivery that is not imported (see store.ts). */
const LIVE_OTHER_SQL = LIVE_DELIVERY_SQL.replace(/\bd\./g, "o.");

/** An unread copy nobody handled at its source. */
const OPEN_COPY_SQL = "x.copy AND x.unread AND x.alone AND a.reply_to IS NULL";
/** T1179: a request, task, decision, alert or owner-signed mail wants somebody, also without needs_reply (unanswered.ts). CASE short-circuits, so only an old open copy's envelope is read. */
const OLD_COPY_SQL = `CASE WHEN ${OPEN_COPY_SQL} AND x.copied_at<? AND m.kind IN ('message','reply','status') AND m.authority IS NULL THEN COALESCE(json_extract(m.envelope,'$.needs_reply'),0)=0 ELSE 0 END`;

/** Office backlog from delivery and message metadata only: states, kinds, receive times, sources and the needs_reply flag.
 *  T1173: group replies once per source using messages_reply. Multiple replies must not multiply a delivery. */
export function officeBacklog(node: MbxNode, slot: string, now = Date.now()): OfficeBacklog {
  const old = iso(now - OLD_COPY_MS);
  const r = node.store.db.prepare(`WITH office AS MATERIALIZED (
      SELECT d.msg_id, d.state IN ('queued','delivered','notified') unread,
        COALESCE(ds.source IN ('forwarded','owner-transferred'),0) copy, ds.at copied_at, ds.origin||'@'||? sender,
        NOT EXISTS (SELECT 1 FROM deliveries o WHERE o.msg_id=d.msg_id AND o.agent NOT IN (d.agent,'owner')
          AND ((o.agent=ds.origin AND o.state IN ('read','acked')) OR (o.state<>'acked' AND ${LIVE_OTHER_SQL}))) alone
      FROM deliveries d LEFT JOIN delivery_sources ds ON ds.msg_id=d.msg_id AND ds.agent=d.agent
      WHERE d.agent=? AND d.state<>'acked' AND NOT ${ARCHIVED_DELIVERY_SQL}
    ), answered AS (
      SELECT DISTINCT from_addr,reply_to FROM messages
      WHERE from_addr IN (SELECT sender FROM office WHERE copy AND unread AND alone) AND reply_to IS NOT NULL
    )
    SELECT COALESCE(SUM(NOT x.copy),0) pending,
      COALESCE(SUM(NOT x.copy AND x.unread),0) unread,
      COALESCE(SUM(NOT x.copy AND COALESCE(json_extract(m.envelope,'$.needs_reply'),0)=1),0) needs_reply,
      COALESCE(SUM(NOT x.copy AND m.kind='alert'),0) alerts,
      MIN(CASE WHEN NOT x.copy AND x.unread THEN m.received_at END) oldest_unread_at,
      MIN(CASE WHEN NOT x.copy THEN m.received_at END) oldest_pending_at,
      COALESCE(SUM(x.copy),0) copies, COALESCE(SUM(x.copy AND x.unread),0) copies_unread,
      COALESCE(SUM(${OPEN_COPY_SQL}),0) open_copies, COALESCE(SUM(${OLD_COPY_SQL}),0) old_copies,
      MIN(CASE WHEN ${OPEN_COPY_SQL} AND NOT (${OLD_COPY_SQL}) THEN x.copied_at END) copies_oldest_unread_at
    FROM office x JOIN messages m ON m.id=x.msg_id
    LEFT JOIN answered a ON a.from_addr=x.sender AND a.reply_to=x.msg_id`).get(node.host, slot, old, old) as Record<string, number | string | null>;
  return { pending: Number(r.pending), unread: Number(r.unread), needs_reply: Number(r.needs_reply), alerts: Number(r.alerts),
    oldest_unread_at: r.oldest_unread_at as string | null, oldest_pending_at: r.oldest_pending_at as string | null,
    copies: { pending: Number(r.copies), unread: Number(r.copies_unread), escalating: Number(r.open_copies) - Number(r.old_copies), old: Number(r.old_copies), oldest_unread_at: r.copies_oldest_unread_at as string | null } };
}

export const readEpisode = (node: MbxNode, key: string): Episode | null => {
  const raw = node.store.get(episodeKey(key));
  try { return raw ? JSON.parse(raw) as Episode : null; } catch { return null; }
};
const writeEpisode = (node: MbxNode, ep: Episode) => node.store.set(episodeKey(ep.key), JSON.stringify(ep));

interface Condition { reason: EpisodeReason; since: number; epoch: number; holder: string | null }

/** The project's current problem, or null when it has a live lead with no unread office mail (or no lead and nothing waiting). */
function conditionOf(s: LeadState, backlog: OfficeBacklog | null, prior: Episode | null, now: number): Condition | null {
  const keep = (reason: EpisodeReason, holder: string | null) =>
    prior && prior.reason === reason && prior.epoch === s.epoch && prior.holder === holder ? Date.parse(prior.since) : now;
  const holder = s.liveness?.generation ?? null;
  if (s.state === "live") {
    const since = backlogSince(backlog);
    if (!since) return null;
    return { reason: "backlog", since: Date.parse(since), epoch: s.epoch, holder };
  }
  if (s.state === "stale") {
    // The last usable heartbeat starts the clock (T593); without one, the first time this host saw it stale.
    const beat = s.liveness?.heartbeat_at ? Date.parse(s.liveness.heartbeat_at) : NaN;
    return { reason: "stale", since: Number.isFinite(beat) ? beat : keep("stale", holder), epoch: s.epoch, holder };
  }
  // A vacancy's clock starts when this home first sees it, not at an expiry long past: succession (T594) fills a confirmed vacancy
  // at once, so the rungs only run for one that stays unfilled. none is only a problem while mail waits for a reader.
  if (s.state === "none" && !backlogPending(backlog)) return null;
  return { reason: "vacant", since: keep("vacant", null), epoch: s.epoch, holder: null };
}

/** Take one notice from the project's budget for `channel`. False: coalesced into what was already sent. */
export function takeBudget(node: MbxNode, key: string, channel: string, now: number): boolean {
  const k = `lead-notice-budget:${channel}:${key}`, day = iso(now).slice(0, 10);
  let b: { day: string; count: number; last: number };
  try { b = JSON.parse(node.store.get(k) ?? "") as typeof b; } catch { b = { day, count: 0, last: 0 }; }
  if (b.day !== day) b = { day, count: 0, last: b.last ?? 0 };
  if (now - b.last < NOTICE_GAP_MS || b.count >= NOTICES_PER_DAY) return false;
  node.store.set(k, JSON.stringify({ day, count: b.count + 1, last: now }));
  return true;
}

/**
 * T491 coalescing: should this urgent office copy produce its own owner notice? Within an open episode only the first one does
 * (the rest are counted on the episode, which the 60-minute owner escalation reports); without an episode the project's urgent
 * budget decides. The caller still writes its exactly-once marker for every copy.
 */
export function coalesceUrgentNotice(node: MbxNode, key: string, now = Date.now()): boolean {
  return node.store.tx(() => {
    const ep = readEpisode(node, key);
    if (!ep) return takeBudget(node, key, "urgent", now);
    if (ep.urgent_at) { ep.urgent_coalesced = (ep.urgent_coalesced ?? 0) + 1; writeEpisode(node, ep); return false; }
    ep.urgent_at = iso(now); writeEpisode(node, ep);
    return true;
  });
}

const ago = (ms: number) => `${Math.round(ms / 1000)} s`;
function headline(s: LeadState, ep: Episode, now: number): string {
  const who = s.head ? `${s.head.agent}@${s.head.host}` : null;
  const since = `${ep.since} (${ago(now - Date.parse(ep.since))} ago)`;
  if (ep.reason === "backlog") return `office mail unread since ${since} while the lead ${who} is live`;
  if (s.state === "stale") return `the lead ${who} is stale (${s.evidence}) since ${since}; it is still the designated lead`;
  if (s.state === "expired") return `the lead claim of ${who} expired ${s.head!.exp}; the project has no lead`;
  if (s.state === "revoked") return `the lead claim of ${who} was revoked; the project has no lead`;
  return `the project has no lead and office mail waits since ${since}`;
}
/** T970: forwarded copies, named apart from the original requests ("" when there are none). */
export const copiesNote = (b: OfficeBacklog): string => b.copies.pending
  ? `; ${b.copies.pending} forwarded copies apart (${b.copies.unread} unread, ${b.copies.escalating} escalating${b.copies.escalating ? ": no other live copy" : ""}${b.copies.old
    ? `; ${b.copies.old} older than 7 days that ask for nothing do not escalate: the lead lists them, oldest first, with mbx_inbox {"limit":200}, then mbx_read or mbx_ack` : ""})` : "";
const backlogLine = (b: OfficeBacklog | null) => b
  ? `office backlog: ${b.pending} unacked original request(s) (${b.unread} unread, ${b.needs_reply} needs_reply, ${b.alerts} alert)${b.oldest_unread_at ? `, oldest unread ${b.oldest_unread_at}` : ""}${copiesNote(b)}`
  : "no office mailbox";

export interface EscalationOutcome { key: string; project: string; episode: string | null; reason: EpisodeReason | null; fired: { rung: Rung; outcome: string }[]; closed?: string }

/** Send one notice exactly once per (episode, rung): the T735 idempotency key makes a retry after an uncertain send a no-op. */
export function sendOnce(node: MbxNode, key: string, d: { to: string[]; kind: "status" | "alert"; subject: string; body: string; reply_to?: string; thread?: string }): "sent" | "already sent" {
  try { node.send({ from: FROM, to: d.to, kind: d.kind, subject: d.subject.slice(0, 200), body: d.body, ...(d.reply_to ? { reply_to: d.reply_to } : {}), ...(d.thread ? { thread: d.thread } : {}) }, undefined, undefined, undefined, undefined, { key }); return "sent"; }
  catch (e) { if ((e as { code?: string }).code === "IDEMPOTENT_DUPLICATE") return "already sent"; throw e; }
}

/**
 * One escalation pass over every project office homed on this host. The daemon runs it every minute, before succession, so the
 * 1800 s rung forwards the stale lead's project work to the office the successor then reads. `notify` is the T491 desktop channel
 * (the daemon passes notifyDesktop; tests capture it). Safe to call by hand; every write is idempotent per episode and rung.
 */
export function runLeadEscalation(node: MbxNode, o: { now?: Date; notify?: (subtitle: string, body: string) => void } & LivenessProbe = {}): EscalationOutcome[] {
  const now = o.now ?? new Date(), t = now.getTime();
  const boxes = node.store.db.prepare("SELECT key,slot,alias,home_host,source,folder,created_at FROM project_mailboxes WHERE home_host=? ORDER BY key").all(node.host) as unknown as ProjectMailbox[];
  if (!boxes.length) return [];
  const probe = passProbe(node, o.inspect);
  const out: EscalationOutcome[] = [];
  for (const box of boxes) {
    const project = box.folder ?? box.key;
    if (resolveProject(project).key !== box.key) continue;
    const s = leadState(node, project, now, probe), backlog = officeBacklog(node, box.slot, t);
    const prior = readEpisode(node, box.key);
    // T597: the office's deterministic auto-response (off unless the lead control turned it on).
    try { runAutoResponse(node, box, s, now); } catch { /* the next pass retries; markers keep it once per sender */ }
    const c = conditionOf(s, backlog, prior, t);
    const res: EscalationOutcome = { key: box.key, project, episode: null, reason: c?.reason ?? null, fired: [] };
    out.push(res);
    const same = prior && c && prior.reason === c.reason && prior.epoch === c.epoch && prior.holder === c.holder;
    const ladder = escalationLadder(node, box.key), age = c ? t - c.since : 0;
    // Unread office mail under a live lead is ordinary until the notice rung; only then is it an episode.
    const ordinary = !same && c?.reason === "backlog" && age < ladder.notice_s * 1000;
    if (prior && !same) {
      // Recovery (or a new head/holder): the episode closes; a new one never inherits its timer or its sent rungs.
      node.store.tx(() => {
        node.store.db.prepare("DELETE FROM kv WHERE k=?").run(episodeKey(box.key));
        node.store.audit("lead.episode", { key: box.key, project, id: prior.id, reason: prior.reason, outcome: c ? "superseded" : "closed", rungs: Object.keys(prior.rungs),
          // T1182: another problem in its place, or copies that only grew old, is no recovery. A lead that came back is one.
          ...(c && !ordinary ? { next: c.reason } : (prior.reason === "backlog" || s.state === "none") && backlog?.copies.old ? { old: backlog.copies.old } : {}),
          // The owner hears that a problem it was told about ended (in the digest); otherwise this is audit only.
          notify: prior.rungs.owner?.outcome === "sent" ? "digest" : "audit" });
      });
      res.closed = prior.id;
    }
    if (!c) continue;
    if (ordinary) { res.reason = null; continue; }
    // The id names the project by a hash of its key (keys are long paths or uuids; a prefix is not unique), the epoch and the open time.
    let ep: Episode = same ? prior! : { id: `${createHash("sha256").update(box.key).digest("hex").slice(0, 16)}:${c.epoch}:${t}`, key: box.key, project, reason: c.reason, epoch: c.epoch, holder: c.holder, since: iso(c.since), opened_at: iso(t), rungs: {} };
    if (!same) node.store.tx(() => { writeEpisode(node, ep); node.store.audit("lead.episode", { key: box.key, project, id: ep.id, reason: ep.reason, outcome: "opened", since: ep.since, epoch: ep.epoch, notify: "audit" }); });
    res.episode = ep.id;
    for (const rung of RUNGS) {
      if (age < ladder[RUNG_FIELD[rung]] * 1000) break;
      const prev = ep.rungs[rung];
      // T1031: a reassign rung that held for an unproven holder runs again once that holder is proven gone.
      const provenSince = rung === "reassign" && prev?.outcome.includes(NOT_PROVEN_GONE) && provenDead(s.liveness);
      if (prev && prev.outcome !== "due" && !provenSince) continue;
      // Progressive: the owner rung never fires in the pass that fired an earlier one, so a daemon that was down does not jump
      // straight to the owner before succession (which runs right after this pass) had its chance.
      if (rung === "owner" && res.fired.length) break;
      const outcome = fire(node, { rung, ep, s, box, backlog, now, probe, notify: o.notify });
      ep = readEpisode(node, box.key) ?? ep;
      if (outcome === "due") break; // not delivered now (uncertain or failed): the next pass retries this rung first
      ep.rungs[rung] = { at: prev?.at ?? iso(t), outcome };
      node.store.tx(() => { writeEpisode(node, ep); node.store.audit("lead.escalation", { key: box.key, project, episode: ep.id, reason: ep.reason, rung, outcome, notify: "audit" }); });
      res.fired.push({ rung, outcome });
    }
  }
  try { deliverOwnerDigest(node, t); } catch { /* the cursor stays: the next pass retries */ }
  return out;
}

/** T1031: why a stale lead keeps its seat and mail (also marks a reassign rung that runs again once the holder is proven gone). */
const NOT_PROVEN_GONE = "not proven gone";

/** T1170: may somebody be reading `name`? A held lease or a session whose process is not known to be gone. A notice to every name a
 *  project ever had left thousands of unread copies in mailboxes nobody uses. */
const running = (node: MbxNode, name: string, probe: Required<LivenessProbe>): boolean =>
  (node.store.db.prepare(`SELECT holder_pid pid, holder_start start FROM identity_leases WHERE name=? AND released_at IS NULL
    UNION SELECT pid, pid_start FROM sessions WHERE agent=? AND pid IS NOT NULL`).all(name, name) as { pid: number; start: string }[])
    .some((r) => !processGone(r.start, probe.inspect(r.pid)));

/** Run one rung. Returns its final outcome, or "due" when its notice could not be confirmed (retried next pass). */
function fire(node: MbxNode, a: { rung: Rung; ep: Episode; s: LeadState; box: ProjectMailbox; backlog: OfficeBacklog | null; now: Date; probe: Required<LivenessProbe>; notify?: (subtitle: string, body: string) => void }): string {
  const { rung, ep, s, box, backlog } = a, t = a.now.getTime(), label = projectLabel(box);
  const what = headline(s, ep, t);
  // The budget is taken once, when the rung is first claimed; a retry of a claimed rung does not take it again.
  const claim = (channel: string): boolean => {
    if (ep.rungs[rung]?.outcome === "due") return true;
    const ok = node.store.tx(() => {
      if (!takeBudget(node, ep.key, channel, t)) return false;
      const cur = readEpisode(node, ep.key) ?? ep;
      cur.rungs[rung] = { at: iso(t), outcome: "due" }; writeEpisode(node, cur);
      return true;
    });
    return ok;
  };
  const deliver = (to: string[], kind: "status" | "alert", subject: string, body: string): string => {
    try { return sendOnce(node, `lead-ep:${ep.id}:${rung}`.slice(0, 100), { to, kind, subject, body }); }
    catch { return "due"; }
  };
  if (rung === "notice") {
    // Members hear it as status (no wake, no storm); a live lead hears its own backlog as an alert. Never the office itself,
    // never the owner (that is the 60-minute rung), never another project's office: no notice can bounce between offices.
    const head = s.head && s.head.host === node.host ? s.head.agent : null;
    // Send rewrites bare project names first, then follows mailbox renames.
    const to = ep.reason === "backlog" ? (head ? [head] : [])
      : membersOf(node, ep.key).filter((m) => running(node, m, a.probe) && m !== head && m !== "owner" && m !== FROM && node.knownLocalName(m)
        && !reservedByProjectMailbox(node.store, m) && !isSlotName(node.resolveAlias(m)));
    if (!to.length) return "no recipients";
    // T597: inbox.pileup-alerts off silences the backlog alert to a live lead only; member and owner notices stay on.
    if (ep.reason === "backlog" && readControls(node, ep.key).pileup_alerts === "off") return "pile-up alerts off (lead control); the owner rung still runs";
    if (!claim(ep.reason === "backlog" ? "lead" : "members")) return "coalesced (notice budget)";
    const body = `${label}: ${what}. ${backlogLine(backlog)}. `
      + (ep.reason === "backlog" ? `Read the project section of your inbox (mbx_inbox), or reassign the work.`
        : ep.reason === "stale" ? "The lead is still designated: this is not a free seat to take. Mail to the project is queued, not lost; a ranked replacement runs at the next rung if the mode allows it."
          : "Mail to the project is queued, not lost. A live project member is appointed by the mode, or the owner designates a lead.")
      + " Metadata only; no message content.";
    return deliver(to, ep.reason === "backlog" ? "alert" : "status", `Project ${label}: ${ep.reason === "backlog" ? "office mail waiting" : "no live lead"}`, body);
  }
  if (rung === "reassign") {
    if (ep.reason === "backlog") {
      // T892 (axiom-app: an idle lead let office mail sit 5 days): a heartbeat is presence, not duty. A lead that is idle (no mbx
      // activity) while office mail is unread past this rung is in duty breach: it hears an alert, and the owner gets a request in
      // every mode. Nothing is appointed: a new lead needs a claim (cleocode T15150), and Cleo caretakes meanwhile (owner decision).
      if (s.liveness?.state !== "idle") return "the lead is live and active; nothing to reassign";
      const head = s.head ? `${s.head.agent}@${s.head.host}` : null;
      const project = box.folder ?? box.key;
      node.store.audit("lead.escalation", { key: ep.key, project, episode: ep.id, rung, outcome: "duty-breach", lead: head,
        backlog: backlog ? { unread: backlog.unread, oldest_unread_at: backlog.oldest_unread_at } : null,
        command: `agentmbx lead set <agent> --project ${project}`, notify: "owner-request" });
      a.notify?.(`AgentMBX: project ${label} lead is idle`, `${what}. ${backlogLine(backlog)}.`);
      if (!head || s.head!.host !== node.host) return "duty breach: the idle lead is on another host; the owner is asked";
      const r = deliver([s.head!.agent], "alert", `Project ${label}: duty breach, office mail unread while you are idle`,
        `${label}: ${what}. ${backlogLine(backlog)}. Read the project section of your inbox (mbx_inbox) now, or release the lead so the owner can designate another. The owner has been asked.`);
      return r === "due" ? "due" : "duty breach: the idle lead was alerted and the owner asked";
    }
    const parts = ["ranked stale-office replacement: lead succession (T594) at this rung"];
    const former = s.head && s.head.host === node.host ? s.head.agent : null;
    if (!former) return `${parts[0]}; no former lead inbox to forward`;
    let plan;
    // T597: the forward target lead control names where the work goes (default: the office); the cutover re-checks it.
    const dest = readControls(node, ep.key).forward_target ?? box.slot;
    try { plan = planCutover(node, { project: box.folder ?? box.key, op: "transfer", source: former, dest, now: a.now, inspect: a.probe.inspect }); }
    catch (e) { return `${parts[0]}; forwarding not planned: ${(e as Error).message}`; }
    if (!plan.plan.preview.pending) return `${parts[0]}; ${former} holds no unread project work`;
    // T1031: the same proof as succession; a stale heartbeat or a running session keeps the lead's mail where it is.
    const blocked = [...(ep.reason === "stale" && !provenDead(s.liveness) ? [`${former} is ${NOT_PROVEN_GONE}`] : []), ...plan.plan.preview.blocked];
    if (blocked.length) {
      node.store.audit("lead.escalation", { key: ep.key, episode: ep.id, rung, outcome: "forward-refused", source: former, blocked, notify: "audit" });
      return `${parts[0]}; forwarding ${former}'s project work refused: ${blocked.join("; ")}`;
    }
    if (plan.decision.approval !== "mode") {
      // Strict (or an unsigned mode): nothing moves; the owner gets an approval request in its digest.
      node.store.audit("lead.escalation", { key: ep.key, project: box.folder ?? box.key, episode: ep.id, rung, outcome: "approval-needed", plan: plan.plan.id,
        summary: cutoverSummary(plan.plan), command: `agentmbx lead inbox transfer ${former} --to ${dest} --project ${box.folder ?? box.key} --apply`, notify: "owner-request" });
      return `${parts[0]}; forwarding ${former}'s ${plan.plan.preview.pending} message(s) needs the owner's approval (${plan.decision.reason})`;
    }
    try {
      const r = applyCutover(node, plan.plan, { kind: "home" }, { now: a.now, inspect: a.probe.inspect });
      return `${parts[0]}; ${former}'s project work: ${r.outcome} to ${dest} (cutover ${r.id})`;
    } catch (e) { return `${parts[0]}; forwarding refused: ${(e as Error).message}`; }
  }
  // owner: blocked recovery in every mode (yolo included).
  if (!claim("owner")) return "coalesced (owner budget)";
  let eligible = 0;
  try { eligible = successionCandidates(node, ep.key, t, a.probe).filter((c) => !c.helper).length; } catch { /* counted as none */ }
  const done = Object.entries(ep.rungs).filter(([r]) => r !== "owner").map(([r, v]) => `${r}: ${v!.outcome}`).join("; ");
  const body = `${label}: ${what}. ${backlogLine(backlog)}. ${eligible ? `${eligible} eligible live member(s) on ${node.host}` : `no eligible reader: no project member that may lead has a verified live session on ${node.host}`}.`
    + `${ep.urgent_at ? ` ${1 + (ep.urgent_coalesced ?? 0)} urgent office message(s) in this episode.` : ""} Mode ${s.mode.mode}${s.mode.authorized ? "" : " (unsigned: nothing is automatic)"}.`
    + `${done ? ` Earlier rungs: ${done}.` : ""} Remedies: reconnect the lead, appoint one (agentmbx lead set <agent> --project ${box.folder ?? box.key}), or move the work (agentmbx lead inbox transfer ...). Metadata only.`;
  const r = deliver(["owner"], "alert", `Project ${label}: lead recovery blocked`, body);
  if (r !== "due") a.notify?.(`AgentMBX: project ${label} is blocked`, `${what}. ${backlogLine(backlog)}.`);
  return r;
}

const DIGEST_EVENTS = ["lead.succession", "project.cutover", "lead.escalation", "lead.episode", "lead.control"];
interface DigestRow { rowid: number; event: string; detail: string | null }

/**
 * Deliver the owner digest (balanced) and approval requests (strict, or an unsigned mode) from the audit rows that already record
 * them (T594 succession, T595 cutovers, these rungs). yolo rows say notify=audit and are never sent. One coalesced message per
 * DIGEST_GAP_MS; a request does not wait for the gap. The cursor advances only after the send is confirmed, under an idempotency
 * key, so a crash or a failed send neither loses nor repeats a digest.
 */
export function deliverOwnerDigest(node: MbxNode, now = Date.now()): string | null {
  const cursorKey = "lead-digest-cursor", atKey = "lead-digest-at";
  const max = (node.store.db.prepare("SELECT COALESCE(MAX(rowid),0) m FROM audit").get() as { m: number }).m;
  const raw = node.store.get(cursorKey);
  if (raw === undefined) { node.store.set(cursorKey, String(max)); return null; } // first run: history is not news
  const cursor = Number(raw) || 0;
  const rows = node.store.db.prepare(`SELECT rowid, event, detail FROM audit WHERE rowid>? AND event IN (${DIGEST_EVENTS.map(() => "?").join(",")}) ORDER BY rowid LIMIT 200`)
    .all(cursor, ...DIGEST_EVENTS) as unknown as DigestRow[];
  if (!rows.length) return null;
  const last = rows.at(-1)!.rowid;
  const items: { request: boolean; line: string }[] = [];
  for (const r of rows) {
    let d: Record<string, unknown>;
    try { d = JSON.parse(r.detail ?? "{}") as Record<string, unknown>; } catch { continue; }
    if (d.notify !== "digest" && d.notify !== "owner-request") continue;
    if (r.event === "project.cutover" && (d.step !== "finalized" || d.default)) continue; // the promotion keep rides on its appointment
    const p = String(d.project ?? d.key ?? "");
    const line = r.event === "lead.succession" ? (d.outcome === "appointed" ? `${p}: ${d.agent} appointed lead (${d.control}, epoch ${d.epoch})` : d.outcome === "returned" ? `${p}: ${d.agent} is back and leads again instead of ${d.from} (epoch ${d.epoch})` : `${p}: approve ${d.control} of ${d.candidate} (epoch ${d.epoch}${d.reason ? `; ${d.reason}` : ""}): agentmbx lead set ${String(d.candidate ?? "").split("@")[0]} --project ${p}`)
      : r.event === "project.cutover" ? `${p}: ${d.op} ${d.source}${d.dest ? ` -> ${d.dest}` : ""}: ${d.outcome}`
        : r.event === "lead.episode" && d.next ? `${p}: not over: ${d.reason} episode closed, now ${d.next}`
          : r.event === "lead.episode" && d.old ? `${p}: no unread mail raises the alarm any more; still unread and only counted: ${d.old} forwarded, older than 7 days (${d.reason} episode closed)`
          : r.event === "lead.episode" ? `${p}: recovered (${d.reason} episode closed)`
          : r.event === "lead.control" ? `${p}: ${d.control} ${d.before ?? "default"} -> ${d.after ?? "office"} by ${d.by ?? "the mode"}`
          : `${p}: ${d.summary ?? d.outcome}${d.command ? ` Approve: ${d.command}` : ""}`;
    items.push({ request: d.notify === "owner-request", line });
  }
  const advance = () => node.store.tx(() => { node.store.set(cursorKey, String(last)); node.store.set(atKey, iso(now)); });
  if (!items.length) { node.store.set(cursorKey, String(last)); return null; }
  const requests = items.filter((i) => i.request), digest = items.filter((i) => !i.request);
  const lastAt = Date.parse(node.store.get(atKey) ?? "");
  if (!requests.length && Number.isFinite(lastAt) && now - lastAt < DIGEST_GAP_MS) return null; // coalesce into the next digest
  const body = [requests.length ? `Needs your approval (${requests.length}):\n${requests.map((i) => `- ${i.line}`).join("\n")}` : "",
    digest.length ? `Done under the lead mode (${digest.length}):\n${digest.map((i) => `- ${i.line}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
  try {
    sendOnce(node, `lead-digest:${cursor}-${last}`, { to: ["owner"], kind: requests.length ? "alert" : "status",
      subject: requests.length ? `Lead lifecycle: ${requests.length} approval request(s)` : `Lead lifecycle digest: ${digest.length} change(s)`, body });
  } catch { return null; }
  advance();
  return body;
}

export type LeadSignalName = "ok" | "unverified" | "stale" | "no-lead" | "expired" | "revoked" | "backlog";
export interface ProjectLeadSignal {
  project: string; key: string; signal: LeadSignalName; level: "ok" | "info" | "warn";
  /** One line an owner understands at a glance: NO LEAD, LEAD UNVERIFIED, LEAD STALE, LEAD EXPIRED, LEAD REVOKED, BACKLOG or OK. */
  summary: string;
  backlog: OfficeBacklog | null;
  episode: { id: string; reason: EpisodeReason; since: string; rungs: Rung[] } | null;
}

/**
 * The owner-visible project-lead signal (lead state/show, mbx_whoami, doctor project-lead). warn: the lead is stale, expired or
 * revoked, the project has no lead while office mail waits, or a live lead let office mail sit past the notice rung. info: no lead
 * and nothing waiting. Read-only.
 */
export function projectLeadSignal(node: MbxNode, project: string, now = new Date(), probe: LivenessProbe = {}, s = leadState(node, project, now, probe)): ProjectLeadSignal {
  const box = projectMailboxByKey(node.store, s.key);
  const backlog = box ? officeBacklog(node, box.slot, now.getTime()) : null;
  const ep = readEpisode(node, s.key);
  const episode = ep ? { id: ep.id, reason: ep.reason, since: ep.since, rungs: (Object.keys(ep.rungs) as Rung[]).filter((r) => ep.rungs[r]!.outcome !== "due") } : null;
  const who = s.head ? `${s.head.agent}@${s.head.host}` : "";
  const waiting = (backlog?.pending ? `; ${backlog.pending} office message(s) waiting${backlog.oldest_pending_at ? ` since ${backlog.oldest_pending_at}` : ""}` : "") + (backlog ? copiesNote(backlog) : "");
  const since = backlogSince(backlog);
  const base = { project, key: s.key, backlog, episode };
  if (s.state === "live") {
    const late = since && now.getTime() - Date.parse(since) >= escalationLadder(node, s.key).notice_s * 1000;
    return late ? { ...base, signal: "backlog", level: "warn", summary: `BACKLOG: the lead ${who} is live, but office mail has been unread since ${since} (${backlog!.unread} original request(s) unread, ${backlog!.pending} pending${copiesNote(backlog!)})` }
      : { ...base, signal: "ok", level: "ok", summary: `OK: ${who} leads${waiting}` };
  }
  const u = s.state === "stale" ? s.liveness?.unverified : undefined;
  // T976: a fresh heartbeat is never LEAD STALE; the transient, unverified state says so, with when it was last confirmed.
  if (u) return { ...base, signal: "unverified", level: "info", summary: `LEAD UNVERIFIED (${u.reason}): ${who} heartbeated ${s.liveness!.heartbeat_age_s} s ago, last confirmed ${u.last_confirmed}; not stale (stale at ${LEAD_STALE_MS / 1000} s), but ${s.reason}${waiting}` };
  if (s.state === "stale") {
    const beat = s.liveness?.heartbeat_at, age = s.liveness?.heartbeat_age_s;
    return { ...base, signal: "stale", level: "warn", summary: `LEAD STALE: ${who || "the head"} (${s.liveness?.state === "stale" ? `heartbeat stale, ${NOT_PROVEN_GONE}` : s.evidence}${beat ? `, last heartbeat ${beat}${age !== null && age !== undefined ? `, ${age} s ago` : ""}` : ""}; stale at ${LEAD_STALE_MS / 1000} s)${waiting}` };
  }
  if (s.state === "expired") return { ...base, signal: "expired", level: "warn", summary: `LEAD EXPIRED: the claim of ${who} expired ${s.head!.exp}; no lead${waiting}` };
  if (s.state === "revoked") return { ...base, signal: "revoked", level: "warn", summary: `LEAD REVOKED: ${who} was revoked by the owner; no lead${waiting}` };
  return { ...base, signal: "no-lead", level: backlogPending(backlog) ? "warn" : "info", summary: `NO LEAD: no lead was ever designated${waiting || "; nothing waiting"}` };
}
