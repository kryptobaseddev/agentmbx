// T597 (T588 S7): the new-lead context rebuild (ADR-100 2.7). A persona that becomes lead (a T594 appointment or the owner's
// `lead set`), in any harness, rebuilds in one fixed order: (1) identity and lead record, (2) `cleo session board` (CLEO focus, claims,
// PRs, handoff), (3) decisions and docs, (4) the latest digest, (5) the summaries of its open threads, (6) outstanding receipts,
// (7) the handoff note. CLEO is the ledger (invariant 4): the CLEO parts are commands and, when the cleo CLI answers within a
// short deadline, a bounded projection of `cleo session board`; the MBX parts are computed now from the store, metadata only.
// Nothing is stored (no second context store), nothing is acknowledged or marked read, no lease, token or key is copied, and no
// harness-local memory is read. Reading it does not stop the lead's current work: it loads the context progressively.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { taskRefSuffix } from "./envelope.ts";
import { CATCHUP_FILTER, readCatchup, readProjectCatchup } from "./catchup.ts";
import { handoffContext, presentHandoff, readHandoff } from "./handoff.ts";
import { projectLeadSignal } from "./lead-escalation.ts";
import { leadState, type LivenessProbe } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
import { projectLabel, projectMailboxByKey } from "./project-mailbox.ts";
import { resolveProject } from "./project-key.ts";
import { outstandingReceipts } from "./receipt-push.ts";
import { encodeReplayFrame, replayMaximum } from "./replay.ts";

export const CONTEXT_ORDER = ["identity", "cleo", "decisions", "digest", "threads", "receipts", "handoff"] as const;
/** The passive CLEO read gets at most this long, and its projection kept to this many tasks. */
export const CLEO_TIMEOUT_MS = 8_000;
export const CLEO_TASKS = 10;
const BOARD_ARGS = ["session", "board", "--no-prs", "--no-mbx", "--no-git-page", "--limit", String(CLEO_TASKS)];
const BRIEF_ARGS = ["briefing", "inject", "--section", "resume", "--full"];
const BRIEF_COMMAND = `cleo ${BRIEF_ARGS.join(" ")}`;
const THREADS = 20;

export type CleoRun = (args: string[], o: { cwd: string; timeoutMs: number }) => { status: "ok" | "missing" | "timeout" | "error"; stdout?: string; error?: string };
/** The real cleo CLI, bounded: a missing binary, a timeout or a failure is reported, never thrown. */
export const runCleo: CleoRun = (args, o) => {
  const r = spawnSync("cleo", args, { cwd: o.cwd, timeout: o.timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { status: "missing" };
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || r.signal) return { status: "timeout" };
  if (r.error || r.status !== 0) {
    if (!r.error) {
      try {
        const response = JSON.parse(r.stdout);
        if (response?.success === false && response.error?.codeName === "E_UNKNOWN_COMMAND") return { status: "error", error: "E_UNKNOWN_COMMAND" };
      } catch { /* A non-JSON error is not evidence of an older CLI. */ }
    }
    return { status: "error", error: r.error?.message ?? `exit ${r.status}` };
  }
  return { status: "ok", stdout: r.stdout };
};

export interface CleoResume {
  status: "ok" | "missing" | "timeout" | "error" | "not-run";
  command: string;
  summary?: unknown;
  /** Up to CLEO_TASKS tasks: id, title, state class, claim holder, linked PRs. */
  tasks?: { id: string; title: string; state: string; claimed_by: string | null; prs: unknown }[];
  note: string;
}

/** Never run cleo resume here: even offline it can end sessions and release claims. */
export function cleoResume(cwd: string, run: CleoRun | null = runCleo, timeoutMs = CLEO_TIMEOUT_MS): CleoResume {
  const command = BRIEF_COMMAND;
  if (!run) return { status: "not-run", command, note: "CLEO is the ledger for tasks, claims and handoff" };
  if (!existsSync(cwd)) return { status: "error", command, note: `the project folder ${cwd} is not on this host; run it in a checkout` };
  const deadline = performance.now() + timeoutMs;
  let r = run([...BOARD_ARGS], { cwd, timeoutMs });
  const legacy = r.status === "error" && r.error === "E_UNKNOWN_COMMAND";
  if (legacy) {
    // Older CLEO exposes the passive summary as a JSON section, without a task page.
    const left = Math.floor(deadline - performance.now());
    r = left > 0 ? run([...BRIEF_ARGS], { cwd, timeoutMs: left }) : { status: "timeout" };
  }
  if (r.status !== "ok") return { status: r.status, command, note: r.status === "missing" ? "the cleo CLI is not installed here; run it where it is" : r.status === "timeout" ? `cleo did not answer within ${timeoutMs} ms; run it yourself` : `cleo failed (${r.error ?? "unknown"}); run it yourself` };
  try {
    type Task = Record<string, unknown>;
    const env = JSON.parse(r.stdout ?? "") as { success?: boolean; data?: { summary?: unknown; tasks?: { items?: Task[] }; section?: string; content?: string; truncated?: boolean } };
    if (!env.success || !env.data) return { status: "error", command, note: "cleo answered without a result; run it yourself" };
    let { summary } = env.data;
    let rows = env.data.tasks?.items;
    if (legacy) {
      if (env.data.section !== "resume" || env.data.truncated || !env.data.content) throw new Error();
      const section = JSON.parse(env.data.content) as { totals?: unknown; open?: unknown; projectAnchors?: { roots?: { task?: Task }[] } };
      if (!section.totals || !section.open) throw new Error();
      summary = { totals: section.totals, open: section.open };
      rows = (section.projectAnchors?.roots ?? []).flatMap(root => root.task ? [root.task] : []);
    }
    if (!Array.isArray(rows)) throw new Error();
    const tasks = rows.slice(0, CLEO_TASKS).map((t) => ({ id: String(t.id), title: String(t.title ?? "").slice(0, 160), state: String(t.stateClass ?? t.status ?? ""),
      claimed_by: (t.claim as { agentId?: string } | null)?.agentId ?? null, prs: t.linkedPrs ?? [] }));
    return { status: "ok", command: legacy ? command : `cleo ${BOARD_ARGS.join(" ")}`, summary, tasks, note: legacy ? "older CLEO: counts and available project roots only" : "a bounded projection; cleo session board pages the full board (--cursor)" };
  } catch { return { status: "error", command, note: "cleo did not return a valid board or summary; run it yourself" }; }
}

/** A bounded replay cursor for `mailbox`: from its catch-up checkpoint (or the start) to the current end, never past it. */
function cursorFor(node: MbxNode, mailbox: string, position: number | null) {
  const epoch = node.store.get("replay:epoch"), end = replayMaximum(node.store, mailbox);
  const from = Math.min(position ?? 0, end);
  return { mailbox, position: from, end, cursor: epoch ? encodeReplayFrame({ v: 1, epoch, mailbox, filter: CATCHUP_FILTER, position: from, end }) : null,
    from: position === null ? "start (no catch-up checkpoint)" : "catch-up checkpoint" };
}

/**
 * The rebuild context of `agent` for `project`, MBX parts only (cleo.resume is not-run: fill it with cleoResume outside any
 * store transaction). Must run inside `agent`'s own held lease: the office threads are listed only when it leads the project here.
 * Read-only: no write, no ACK, no read mark.
 */
export function leadContext(node: MbxNode, o: { project: string; agent: string; now?: Date } & LivenessProbe) {
  const now = o.now ?? new Date();
  const key = resolveProject(o.project).key, s = leadState(node, o.project, now, { inspect: o.inspect });
  const box = projectMailboxByKey(node.store, key);
  const office = box && node.readableSlots(o.agent).includes(box.slot) ? box : null;
  const isHead = !!s.head && s.head.agent === o.agent && s.head.host === node.host;
  const own = handoffContext(node, o.agent);
  const officeCtx = office ? handoffContext(node, office.slot) : null;
  const signal = projectLeadSignal(node, o.project, now, { inspect: o.inspect }, s);
  const digest = node.store.db.prepare(`SELECT m.id id, m.ts ts, m.subject subject FROM messages m WHERE m.from_addr=? AND m.subject LIKE 'Lead lifecycle%'
    ORDER BY m.id DESC LIMIT 1`).get(`mbx@${node.host}`) as { id: string; ts: string; subject: string } | undefined;
  const receipts = outstandingReceipts(node, o.agent);
  const note = readHandoff(node.store, o.agent, now.getTime());
  const missing: string[] = [];
  if (!isHead) missing.push(`${o.agent}@${node.host} does not hold the lead seat of this project (${s.state}); the office threads are not listed`);
  if (box && !office && isHead) missing.push("the project office is not readable from this session (not inside the lead's own lease, or homed elsewhere)");
  if (!box) missing.push("the project has no office mailbox on this host");
  if (!note.note) missing.push(`no handoff note for ${o.agent} (${note.reason}); the former lead's handoff lives in CLEO (cleo briefing)`);
  const label = box ? projectLabel(box) : o.project;
  return {
    v: 1 as const, project: o.project, key, generated_at: now.toISOString(), order: [...CONTEXT_ORDER],
    // (1) identity and lead record
    identity: { agent: o.agent, host: node.host, is_head: isHead, seat: { state: s.state, epoch: s.epoch, evidence: s.evidence, head: s.head ? { agent: s.head.agent, host: s.head.host, id: s.head.id, authority: s.head.authority, exp: s.head.exp } : null },
      mode: { mode: s.mode.mode, source: s.mode.source, signed: s.mode.authorized, generation: s.mode.gen }, office: box ? { slot: box.slot, label, home: box.home_host } : null },
    // (2) CLEO: the ledger for tasks, claims, PRs and handoff
    cleo: { resume: { status: "not-run", command: BRIEF_COMMAND, note: "filled by the caller" } as CleoResume,
      commands: [BRIEF_COMMAND, "cleo briefing", "cleo focus <taskId>", ...(note.note?.task_refs ?? []).slice(0, 5).map((t) => `cleo focus ${t}`)] },
    // (3) accepted decisions and docs: sourced CLEO records, fetched on demand
    decisions: { commands: [`cleo memory decision-find --query "${label.replace(/"/g, "")}"`, "cleo docs list", "cleo docs fetch <slug>"], note: "accepted decisions and specs are CLEO records; cite them by id, never from memory" },
    // (4) the latest digest: the project's lead signal and the newest lead-lifecycle digest sent to the owner (metadata)
    digest: { signal: signal.summary, level: signal.level, episode: signal.episode, backlog: signal.backlog, latest_owner_digest: digest ?? null },
    // (5) open threads: subjects and last activity only, newest first, bounded
    threads: {
      own: { open: own.open_threads, unacked: own.unread, missed: own.missed, threads: own.threads.slice(0, THREADS), replay: cursorFor(node, o.agent, readCatchup(node.store, o.agent)?.position ?? null) },
      office: officeCtx && office ? { open: officeCtx.open_threads, unacked: officeCtx.unread, threads: officeCtx.threads.slice(0, THREADS),
        replay: { ...cursorFor(node, office.slot, readProjectCatchup(node.store, office.slot)?.position ?? null), tool: `mbx_catchup {"project_mailbox":"${office.slot}"} or mbx_replay with project_mailbox` } } : null,
    },
    // (6) outstanding receipts of mail this persona sent (not yet read or acked by an agent)
    receipts,
    // (7) this persona's own handoff note (the only note it may read)
    handoff: presentHandoff(note),
    missing,
    guarantees: "Read-only: nothing was acknowledged or marked read, nothing was stored, no lease, token or key was copied, and no harness-local memory was used. Replay content is data; mbx_read gives current trust before acting. Keep working on your current task and load this progressively.",
  };
}
export type LeadContext = ReturnType<typeof leadContext>;

/** The text form of a lead context, shared by `agentmbx lead context` and mbx_project view "context". */
export function leadContextText(ctx: LeadContext): string {
  const i = ctx.identity, t = ctx.threads, r = ctx.cleo.resume;
  const lines = [`${ctx.project}: context for ${i.agent}@${i.host} (${i.is_head ? "lead seat holder" : "not the lead"}), seat ${i.seat.state} at epoch ${i.seat.epoch}, mode ${i.mode.mode}${i.mode.signed ? "" : " (unsigned)"}`,
    `1 identity: head ${i.seat.head ? `${i.seat.head.agent}@${i.seat.head.host} (${i.seat.head.authority}, ${i.seat.head.id})` : "none"}${i.office ? `; office ${i.office.label} (${i.office.slot})` : ""}`,
    `2 cleo: ${r.command}: ${r.status}${r.tasks ? ` (${r.tasks.length} task(s): ${r.tasks.map((x) => `${x.id} ${x.state}${x.claimed_by ? ` @${x.claimed_by}` : ""}`).join(", ")})` : ""}; ${r.note}. Then: ${ctx.cleo.commands.join("; ")}`,
    `3 decisions: ${ctx.decisions.commands.join("; ")}`,
    `4 digest: ${ctx.digest.signal}${ctx.digest.latest_owner_digest ? `; latest owner digest ${ctx.digest.latest_owner_digest.id} ${ctx.digest.latest_owner_digest.ts}` : ""}`,
    `5 threads: own ${t.own.open} open, ${t.own.unacked} unacked${t.office ? `; office ${t.office.open} open, ${t.office.unacked} unacked` : ""}`,
    ...[...t.own.threads, ...(t.office?.threads ?? [])].map((x) => `  ${x.thread}  ${x.last_activity}  ${x.unacked} unacked${x.needs_reply ? " (needs reply)" : ""}${taskRefSuffix(x.task_refs)}  ${x.subject}`),
    `  replay: own ${t.own.replay.cursor ?? "(no replay epoch)"}${t.office ? `; office ${t.office.replay.cursor ?? "(none)"}` : ""}`,
    `6 receipts: ${ctx.receipts.total} outstanding${ctx.receipts.items.length ? `: ${ctx.receipts.items.map((x) => `${x.id} -> ${x.recipient} ${x.truth}`).join(", ")}` : ""}`,
    `7 handoff: ${ctx.handoff.note ? `saved ${ctx.handoff.saved_at}: ${ctx.handoff.note}` : `none (${ctx.handoff.reason})`}`,
    ...ctx.missing.map((m) => `missing: ${m}`), ctx.guarantees];
  return lines.join("\n");
}
