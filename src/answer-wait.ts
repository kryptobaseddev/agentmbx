// T1175: does the session that holds a mailbox wait for its person? Only a harness that says when such a dialog opens AND when
// it closes can answer. Claude Code does: it records status "waiting" with waitingFor for its process, the state that
// `claude agents --json` prints (code.claude.com/docs/en/agent-view), and replaces it when the dialog closes. The state is read
// fresh each time and nothing of it is stored, so an answered dialog or an ended process leaves nothing behind.
// Every other harness is "unknown": Codex and Kimi run our PermissionRequest hook when a dialog opens, but no hook we install
// says that it was answered, and an approved command can run for an hour; Grok, Hermes and agy have no such hook wired;
// OpenCode's pending requests are only in its server API.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MbxNode } from "./node.ts";
import { claudeSessionId } from "./proc.ts";
import { leadAgentOf } from "./project-mailbox.ts";
import { isSlotName } from "./project-slot.ts";
import type { Store } from "./store.ts";

export type AnswerWait = { state: "waiting"; since: string } | { state: "not-waiting" } | { state: "unknown"; reason: string };

/** The documented waitingFor values that are a question or a permission decision. "dialog open" can be any menu. */
const ASKS = new Set(["permission prompt", "input needed", "sandbox request"]);
const dirKey = (pid: number) => `claude-config-dir:${pid}`;
const defaultDir = () => join(homedir(), ".claude");

/** The daemon does not share a session's CLAUDE_CONFIG_DIR, so the session's MCP server records it for the Claude process. */
export function rememberClaudeDir(store: Store, pid: number, env: NodeJS.ProcessEnv, cwd: string): void {
  const dir = resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"));
  if ((store.get(dirKey(pid)) ?? defaultDir()) !== dir) store.set(dirKey(pid), dir);
}

/** Read-only. A project mailbox answers for its lead's session. */
export function answerWait(node: MbxNode, name: string, now = Date.now()): AnswerWait {
  const unknown = (reason: string): AnswerWait => ({ state: "unknown", reason });
  const agent = isSlotName(name) ? leadAgentOf(node, name, new Date(now)) : name;
  const lease = agent && node.store.db.prepare("SELECT cli, session_id FROM identity_leases WHERE name=? AND released_at IS NULL").get(agent) as { cli: string; session_id: string } | undefined;
  if (!agent || !lease) return unknown("no session holds this mailbox");
  if (lease.cli !== "claude") return unknown(`AgentMBX gets no signal from ${lease.cli} that says when a dialog opens and closes`);
  // Only the session that holds the lease answers: an older one still bound to this name says nothing about the holder.
  const s = node.sessionsFor(agent).find((x) => x.cli === "claude" && x.session_id === lease.session_id && !!x.pid && node.sameSession(x.pid, x));
  if (!s) return unknown("the Claude Code session that holds it was not found running");
  const dir = node.store.get(dirKey(s.pid!)) ?? defaultDir();
  // The file must name this conversation and this process birth: one that an earlier process left behind proves nothing.
  if (claudeSessionId(s.pid!, s.pid_start, { env: { CLAUDE_CONFIG_DIR: dir }, cwd: "/" }) !== s.session_id) return unknown("Claude Code's own record of this session was not found");
  try {
    const f = JSON.parse(readFileSync(join(dir, "sessions", `${s.pid}.json`), "utf8")) as Record<string, unknown>;
    if (f.sessionId !== s.session_id) return unknown("the session changed while it was read");
    if (f.status === "busy" || f.status === "idle") return { state: "not-waiting" };
    if (f.status !== "waiting") return unknown(typeof f.status === "string" ? "Claude Code reports a state that says neither yes nor no" : "this Claude Code version records no session status");
    if (typeof f.waitingFor !== "string" || !ASKS.has(f.waitingFor)) return unknown("a dialog is open that Claude Code does not name as a question or a permission prompt");
    const at = f.statusUpdatedAt;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0 || at > now + 60_000) return unknown("Claude Code did not record since when it waits");
    return { state: "waiting", since: new Date(at).toISOString() };
  } catch { return unknown("Claude Code's own record of this session could not be read"); }
}

/** One wording for receipts and `doctor wake`. */
export const answerWaitText = (w: AnswerWait): string =>
  w.state === "waiting" ? `waiting for an answer from its person since ${w.since.slice(0, 19)}Z (a question or permission dialog is open)`
    : w.state === "unknown" ? `unknown whether it waits for an answer from its person (${w.reason})` : "not waiting for an answer from its person";
