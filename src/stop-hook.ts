// T923: the Claude Stop decision, shared by the node hook (cli.ts hook stop) and the daemon (mcp-relay MBXSTOP1), so the
// same store state gives the same output on either path. T973: Codex and agy share it (MBXCODEXSTOP1, MBXAGYSTOP1).
import { agyHookOutput } from "./agy-hook.ts";
import { WAKE_KINDS, type MbxNode } from "./node.ts";
import { projectNoticeBoxes } from "./project-mailbox.ts";
import { unansweredReminder } from "./unanswered.ts";
import { hasWakeAuthority, reconcileWatchReported, wakeTextFor, type PendingRow } from "./wake.ts";

/** Wake-worthy live mail not read yet, received after `seen`, not self-sent. T584 AC3: `digest` narrows to WAKE_KINDS. T1166: mail
 *  in `slots` (the project mailboxes the agent leads) continues its turn like its own; each row names the mailbox it sits in. */
export function freshStopMail(node: MbxNode, agent: string, seen: string, digest: boolean, slots: string[] = projectNoticeBoxes(node, agent).map((b) => b.slot)): PendingRow[] {
  // T673: only mail not read yet. T913: live work only; imported backlog never continues a turn.
  return [agent, ...slots].flatMap((mailbox) => node.inbox(mailbox, { limit: 50, live: true })
    .filter(m => m.state !== "read" && m.received_at > seen && m.from_addr !== `${agent}@${node.host}` && node.wantsWake(agent, m)
      && hasWakeAuthority(node, agent, m) && (!digest || WAKE_KINDS.has(m.kind))).map((m) => ({ ...m, agent: mailbox })));
}

/** The block continuation as `cli` reads it: agy's {"decision":"continue"}, otherwise {"decision":"block"}. */
const blockText = (cli: string, reason: string): string =>
  `${cli === "agy" ? agyHookOutput("Stop", reason) : JSON.stringify({ decision: "block", reason })}\n`;

/** The Claude, Codex or agy Stop hook's stdout ("" for nothing) for a bound `agent`; `session` is the hook's session id. Writes the
 *  stopseen marker, the watch-reported reconcile, the unanswered-reminder throttle and the continuation record, as the node hook did. */
export function stopDecision(node: MbxNode, cli: "claude" | "codex" | "agy", agent: string, session: string, digest: boolean, now = Date.now()): string {
  const mark = `stopseen:${cli}:${session}`, seen = node.store.get(mark) ?? new Date(now - 10 * 60_000).toISOString();
  const slots = projectNoticeBoxes(node, agent).map((b) => b.slot); // one lookup for the mail and the reminder
  const fresh = freshStopMail(node, agent, seen, digest, slots);
  // T667: the mail this Stop surfaces rides the continuation; read/acked mail is handled.
  reconcileWatchReported(node, agent, fresh.map(m => m.id));
  if (!fresh.length) {
    // T765: before going idle, name work mail read 30+ min ago with no reply or ack (the reminder's own throttle bounds it).
    const due = unansweredReminder(node, agent, `${cli}:${session}`, now, slots);
    return due && node.allowContinue(agent, null, now) ? blockText(cli, due) : "";
  }
  node.store.set(mark, fresh.map((m) => m.received_at).sort().at(-1)!);
  if (!node.allowContinue(agent, fresh[0].thread, now)) return "";
  const reason = `${wakeTextFor(node, agent, fresh)} Before stopping: read, act, reply, ack.`;
  return blockText(cli, reason);
}
