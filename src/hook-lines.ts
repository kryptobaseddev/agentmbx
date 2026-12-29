// T973: the bound-session hook decisions shared by the node hook (cli.ts hook) and the daemon (mcp-relay provider words), so the
// same store state gives the same bytes on either path. Each function writes the same markers the node hook did.
import type { MbxNode } from "./node.ts";
import { AGY_NAG_MS, AGY_WATCHER_INSTRUCTION, AGY_WATCHER_REMINDER, agyHookOutput } from "./agy-hook.ts";
import { selfWatchInstruction } from "./mcp.ts";
import { policyBrief } from "./policy.ts";
import { projectNoticeBoxes, type NoticeBox } from "./project-mailbox.ts";
import { LIVE_DELIVERY_SQL, unreadPhrase } from "./store.ts";
import { unansweredReminder } from "./unanswered.ts";
import { humanPromptKey, isHumanPrompt, isWakePrompt, liveWatcher } from "./wake.ts";

/** What the hook prints for `context` on Claude, Codex, Grok and agy: one JSON line, or "" when agy has no output for the event. */
export function hookText(cli: string, event: string, context: string): string {
  if (cli === "agy") { const out = agyHookOutput(event, context); return out ? `${out}\n` : ""; }
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } })}\n`;
}

/** T670: the agent's unacked live deliveries with their state, for the hook notices. T913: imported backlog never triggers a notice. */
export function unackedDeliveries(node: MbxNode, agent: string): { msg_id: string; state: string }[] {
  return node.store.db.prepare(`SELECT d.msg_id, d.state FROM deliveries d WHERE d.agent=? AND d.state <> 'acked' AND ${LIVE_DELIVERY_SQL} ORDER BY d.msg_id`).all(agent) as { msg_id: string; state: string }[];
}

/** T1166: one notice part per project mailbox in `boxes` that holds mail not read yet ("3 unread for project cleocode"), with its
 *  ids as `<slot>:<id>`. Nothing for an empty box, so an agent that leads nothing (or whose project has no mail) reads as before. */
export function projectUnread(node: MbxNode, boxes: NoticeBox[]): { parts: string[]; ids: string[] } {
  const parts: string[] = [], ids: string[] = [];
  for (const box of boxes) {
    const rows = unackedDeliveries(node, box.slot).filter((r) => r.state !== "read");
    if (rows.length) parts.push(`${rows.length} unread for project ${box.label}`);
    for (const r of rows) ids.push(`${box.slot}:${r.msg_id}`);
  }
  return { parts, ids };
}

/** The unread mail a session of `agent` is told about, as `<mailbox>:<id>`: its own, then each project mailbox it leads (T1166).
 *  Hooks compare this set with the one they last saw, so mail to a project counts as a new arrival for its lead and for nobody else. */
export const unreadNoticeIds = (node: MbxNode, agent: string, boxes = projectNoticeBoxes(node, agent)): string[] =>
  [...unackedDeliveries(node, agent).filter((r) => r.state !== "read").map((r) => `${agent}:${r.msg_id}`), ...projectUnread(node, boxes).ids];

/** T670: read-but-unacked mail, named apart from unread mail in the hook notices. */
export const readAckLine = (n: number): string => `${n} read, unacked`;

/**
 * The mail lines of a bound prompt or post-tool hook (`key` is the session id, or the provider pid without one): the owner-prompt
 * stamp, the unread notice once per new id (prompt) or per call (post-tool) with the policy recap once, the read-but-unacked line
 * once per changed set, and the unanswered-work reminder. Provider notes (resume, watcher) follow in the caller.
 */
export function hookMailLines(node: MbxNode, cli: string, event: "prompt" | "post-tool", agent: string, key: string, input: Record<string, unknown>): string[] {
  if (event === "prompt" && isHumanPrompt(input.prompt)) node.store.set(humanPromptKey(agent), new Date().toISOString());
  const n = node.newCount(agent), lines: string[] = [];
  // T1166: mail to a project this agent leads is said apart, after its own ("2 unread · 3 unread for project cleocode").
  const boxes = projectNoticeBoxes(node, agent), office = projectUnread(node, boxes);
  const unreadLine = () => `[mbx] ${[...(n ? [unreadPhrase(n, node.importedCount(agent))] : []), ...office.parts].join(" · ")}`;
  // A wake prompt is itself the notice: don't repeat it in the same turn (owner, 2026-10-02).
  const wakePrompt = event === "prompt" && isWakePrompt(input.prompt);
  // The policy recap is sent once per session, and again only when the policies change.
  const brief = policyBrief(node.store.db, agent, node.host), briefKey = `policy-noticed:${cli}:${key}:${agent}`;
  const newBrief = brief && node.store.get(briefKey) !== brief;
  // T584: a prompt names an unread id once. Post-tool keeps its own toolseen gate (the caller's).
  // The snapshot is recorded on a wake prompt too, so the next human prompt does not repeat those ids.
  if (event === "prompt") {
    const promptKey = `promptseen:${cli}:${key}:${agent}`;
    const previous = new Set<string>(JSON.parse(node.store.get(promptKey) ?? "[]"));
    const ids = [...unackedDeliveries(node, agent).filter((r) => r.state !== "read").map(r => `${agent}:${r.msg_id}`), ...office.ids];
    const snapshot = JSON.stringify(ids);
    if (snapshot !== (node.store.get(promptKey) ?? "[]")) node.store.set(promptKey, snapshot);
    if ((n || office.ids.length) && !wakePrompt && ids.some((id) => !previous.has(id))) {
      lines.push(`${unreadLine()}${newBrief ? brief : ""}`);
      if (newBrief) node.store.set(briefKey, brief);
    }
  } else if ((n || office.ids.length) && !wakePrompt) {
    lines.push(`${unreadLine()}${newBrief ? brief : ""}`);
    if (newBrief) node.store.set(briefKey, brief);
  }
  // T670: read-but-unacked mail is not unread. A prompt names it once per session and again only when that set changes.
  if (event === "prompt" && !wakePrompt) {
    const readKey = `readseen:${cli}:${key}:${agent}`;
    const readIds = unackedDeliveries(node, agent).filter((r) => r.state === "read").map(r => r.msg_id);
    const readSnap = JSON.stringify(readIds);
    if (readSnap !== (node.store.get(readKey) ?? "[]")) {
      node.store.set(readKey, readSnap);
      if (readIds.length) lines.push(`[mbx] ${readAckLine(readIds.length)}`);
    }
    // T765: work mail read 30+ min ago with no reply or ack is named by id (shares its throttle with the Stop reminder).
    const due = unansweredReminder(node, agent, `${cli}:${key}`, Date.now(), boxes.map((b) => b.slot));
    if (due) lines.push(due);
  }
  return lines;
}

/** T725: Antigravity watcher note for one prompt: the full instruction once, then a one-line reminder at most every
 *  AGY_NAG_MS while no watcher runs. An explicit MBX_SELF_WATCH choice is the full text once and is not
 *  repeated as the short reminder. `env` is the hook's environment (the daemon passes none: the launcher keeps that choice on node). */
export function agyWatcherNote(node: MbxNode, agent: string, session: string | number, delegated: () => boolean, env: NodeJS.ProcessEnv = process.env): string | null {
  if (liveWatcher(node, agent)) return null;
  const full = selfWatchInstruction({ delegated: delegated(), cli: "agy", env });
  if (!full) return null;
  const key = `agynag:${session}:${agent}`, last = Date.parse(node.store.get(key) ?? "");
  if (Number.isFinite(last) && (full !== AGY_WATCHER_INSTRUCTION || Date.now() - last < AGY_NAG_MS)) return null;
  node.store.set(key, new Date().toISOString());
  return Number.isFinite(last) ? AGY_WATCHER_REMINDER : full;
}
