// TBD-WAKE: `agentmbx doctor wake <recipient> [--from <sender>[@host]]` explains, read-only, whether mail from a sender
// would wake a recipient and exactly why not: authority (policy, lead grant, owner authority, wake-only policy, rate limit,
// unverified sender) and the recipient's provider wake path (live session, push path). It never sends, wakes or writes.
import type { MbxNode, WakeDecision } from "./node.ts";
import { effectivePolicy, MAX_HOP, policySummary, sameOwnerWakeRate, storedPolicies, wakeDenyFor, wakePolicyFor, policyUnexpired } from "./policy.ts";
import { nexusMailStatus } from "./nexus-sender.ts";
import { NEXUS_HOST_RE } from "./owner-approval.ts";
import { leadGrantForSender } from "./lead-grants.ts";
import { answerWait, answerWaitText, type AnswerWait } from "./answer-wait.ts";
import { mailboxLiveness } from "./receipts.ts";
import type { MessageRow } from "./store.ts";

export interface WakeExplanation {
  recipient: string; host: string; sender: string | null;
  path: { live: boolean; state: string; mode: string; detail: string };
  /** T1175: whether the holding session waits for its person; null when no session holds the mailbox. */
  waiting_for_answer: AnswerWait | null;
  /** Same-owner evidence for the sending host (the default wake path), or null without --from. */
  same_owner: { ok: true; evidence: string } | { ok: false; reason: string } | null;
  if_leased: WakeDecision | null; if_unverified: WakeDecision | null;
  /** A Nexus sender can only send cloud-delegated mail. */
  if_cloud_delegated?: WakeDecision;
  recent: { id: string; from: string; kind: string; wants_wake: boolean; decision: WakeDecision }[];
  wake_policies: { id: string; summary: string }[];
}

/** What-if for a sender with no message yet: the same rules the dispatcher applies (wakeDecision), without the per-message rate count. */
function hypothetical(node: MbxNode, agent: string, fromAgent: string, fromHost: string, verified: boolean | "nexus"): WakeDecision {
  const deny = wakeDenyFor(node.store.db, { agent, host: node.host, fromAgent, fromHost });
  if (deny) return { allowed: false, via: null, policy: deny, reason: `owner wake deny ${deny} stops ${fromAgent}@${fromHost} from waking ${agent}` };
  if (verified === "nexus") {
    const mail = nexusMailStatus(node);
    if (!mail.enabled) return { allowed: false, via: null, reason: mail.detail };
    if (mail.host !== fromHost) return { allowed: false, via: null,
      reason: `Phone approval covers only ${mail.host}. Send from that organization.` };
    const r = sameOwnerWakeRate();
    return { allowed: true, via: "nexus", rate: { used: 0, limit: r.per_sender, window_s: r.window_s },
      reason: `${mail.detail} Up to ${r.per_sender} messages per sender in ${r.window_s} seconds, at most ${MAX_HOP} relay hops. It grants no other authority.` };
  }
  if (verified) {
    const lead = leadGrantForSender(node, agent, fromAgent, fromHost);
    const p = effectivePolicy(node.store.db, { agent, host: node.host, fromAgent, fromHost, lead });
    if (p.level !== "ask") return { allowed: true, via: p.ids.length ? "policy" : "lead-grant", reason: `owner policy ${p.level} lets ${fromAgent}@${fromHost} wake ${agent}` };
  }
  const w = wakePolicyFor(node.store.db, { agent, host: node.host, fromAgent, fromHost, senderVerified: verified });
  if (w.ok) return { allowed: true, via: "wake-policy", policy: w.id, rate: { used: 0, limit: w.rate.per_sender, window_s: w.rate.window_s },
    reason: `owner wake policy ${w.id} lets ${fromAgent}@${fromHost}${verified ? "" : " (unverified sender, opted in)"} wake ${agent}, up to ${w.rate.per_sender} per ${w.rate.window_s} s; it grants no other authority` };
  const same = node.sameOwner(fromHost);
  if (same.ok) {
    const r = sameOwnerWakeRate();
    return { allowed: true, via: "same-owner", evidence: same.evidence, rate: { used: 0, limit: r.per_sender, window_s: r.window_s },
      reason: `same owner by default (${same.evidence})${verified ? "" : ", no identity lease needed"}: up to ${r.per_sender} per sender per ${r.window_s} s; a signal only, it grants no other authority` };
  }
  const remote = fromHost !== node.host;
  return { allowed: false, via: null, reason: `not the same owner (${same.reason}); ${w.reason}; the owner can allow it: agentmbx policy wake ${agent} --from-agents ${fromAgent}${remote ? ` --from-hosts ${fromHost}` : ""}${verified ? "" : " --unverified"}` };
}

export function explainWake(node: MbxNode, recipient: string, sender?: string): WakeExplanation {
  const [fromAgent, fromHost] = sender ? [sender.split("@")[0], sender.split("@")[1] || node.host] : [null, null];
  const nexus = fromHost && fromHost !== node.host && NEXUS_HOST_RE.test(fromHost) && !node.approvedPeer(fromHost);
  const live = mailboxLiveness(node, recipient);
  const rows = (node.store.db.prepare(`SELECT m.*, d.state FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.agent=? AND d.state <> 'acked' ${fromAgent ? "AND m.from_addr=?" : ""} ORDER BY m.received_at DESC LIMIT 5`)
    .all(...(fromAgent ? [recipient, `${fromAgent}@${fromHost}`] : [recipient])) as unknown as MessageRow[]);
  const wake_policies = storedPolicies(node.store.db).valid
    .filter(p => p.rec.cap === "wake" && p.currentOwner && !p.revoked && policyUnexpired(p.rec.exp) && (p.rec.to.agents.includes("*") || p.rec.to.agents.includes(recipient)))
    .map(p => ({ id: p.rec.id, summary: policySummary(p.rec) }));
  return {
    recipient, host: node.host, sender: fromAgent ? `${fromAgent}@${fromHost}` : null,
    path: { live: live.live, state: live.state, mode: node.deliveryMode(recipient), detail: live.detail },
    waiting_for_answer: live.live ? answerWait(node, recipient) : null,
    same_owner: fromHost && !nexus ? node.sameOwner(fromHost) : null,
    if_leased: fromAgent && !nexus ? hypothetical(node, recipient, fromAgent, fromHost!, true) : null,
    if_unverified: fromAgent && !nexus ? hypothetical(node, recipient, fromAgent, fromHost!, false) : null,
    ...(fromAgent && nexus ? { if_cloud_delegated: hypothetical(node, recipient, fromAgent, fromHost!, "nexus") } : {}),
    recent: rows.map(m => ({ id: m.id, from: m.from_addr, kind: m.kind, wants_wake: node.wantsWake(recipient, m), decision: node.wakeDecision(m, recipient) })),
    wake_policies,
  };
}

export function formatWakeExplanation(x: WakeExplanation): string {
  const mark = (d: WakeDecision) => `${d.allowed ? "✔ would wake" : "✖ would not wake"}: ${d.reason}`;
  const lines = [`wake check for ${x.recipient}@${x.host}${x.sender ? ` from ${x.sender}` : ""}`,
    `  wake path: ${x.path.live ? "a session holds it" : "no live session"} (${x.path.state}; delivery ${x.path.mode}); ${x.path.detail}`];
  if (x.waiting_for_answer) lines.push(`  person: ${answerWaitText(x.waiting_for_answer)}${x.waiting_for_answer.state === "waiting" ? "; it reads no mail until the dialog is answered" : ""}`);
  if (!x.path.live) lines.push("  even with authority, nothing is woken until a session holds this mailbox; mail waits for it");
  else if (!x.path.mode.startsWith("push")) lines.push("  this session has no push path: an allowed wake falls back to its watcher or the next prompt");
  if (x.same_owner) lines.push(x.same_owner.ok ? `  same owner: yes (${x.same_owner.evidence}); agents under one owner wake each other by default` : `  same owner: no (${x.same_owner.reason}); only an owner policy or wake policy can let it wake`);
  if (x.if_leased) lines.push(`  sent from a leased session: ${mark(x.if_leased)}`);
  if (x.if_unverified) lines.push(`  sent with no lease (unverified): ${mark(x.if_unverified)}`);
  if (x.if_cloud_delegated) lines.push(`  from Cleo Nexus: ${mark(x.if_cloud_delegated)}`);
  for (const r of x.recent) lines.push(`  unacked ${r.id} from ${r.from} (${r.kind}): ${r.wants_wake ? mark(r.decision) : "this kind does not wake (status, or no needs_reply/mention/urgent)"}`);
  lines.push(x.wake_policies.length ? `  wake policies and denies: ${x.wake_policies.map(p => `${p.id.slice(-6)} ${p.summary}`).join("; ")}` : "  wake policies: none for this recipient");
  return lines.join("\n");
}
