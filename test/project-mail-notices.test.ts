// T1166: mail to a project mailbox reaches the project's live lead wherever its own mail does (inbox, hook lines, Stop, wake),
// the sender's receipt says who has it, a new lead inherits what waits without a second copy, and nobody else in the project
// hears of it. The cause was that every notice counted only the lead's personal mailbox.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonical, signData } from "../src/crypto.ts";
import { hookMailLines, unreadNoticeIds } from "../src/hook-lines.ts";
import { StatementSync } from "node:sqlite";
import { IdentityLeases } from "../src/identity-leases.ts";
import { makeLead, makeLeadRevocation, revokeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { posttoolMarkerPath } from "../src/posttool.ts";
import { slotFor } from "../src/project-slot.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { projectNoticeBoxes } from "../src/project-mailbox.ts";
import { noteProject } from "../src/registry.ts";
import { stopDecision } from "../src/stop-hook.ts";
import { REMIND_AFTER_MS, unansweredReminder } from "../src/unanswered.ts";
import { dispatchWakes } from "../src/wake.ts";
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";
import { sendLeased } from "./helpers/leased-send.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const PASS = "test-only-passphrase";
const CLEO_ID = "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f";
const SLOT = slotFor(CLEO_ID);
const LEAD = "agentmbx-lead", SECOND = "agentmbx-second", WORKER = "agentmbx-worker";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1166-")), root = mkdtempSync(join(tmpdir(), "mbx-t1166-root-"));
  const n = new MbxNode(home, { host: "alpha" });
  const log = join(home, "calls"), bin = join(home, "codex");
  writeCodexQueueStub(bin, { format: "args" });
  const old = { MBX_CODEX_BIN: process.env.MBX_CODEX_BIN, MBX_TEST_WAKE_LOG: process.env.MBX_TEST_WAKE_LOG, MBX_NO_DESKTOP: process.env.MBX_NO_DESKTOP };
  Object.assign(process.env, { MBX_CODEX_BIN: bin, MBX_TEST_WAKE_LOG: log, MBX_NO_DESKTOP: "1" });
  t.after(() => {
    n.close();
    for (const d of [home, root]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const project = join(root, "agentmbx");
  mkdirSync(join(project, ".cleo"), { recursive: true });
  writeFileSync(join(project, ".cleo", "project-id"), "# CLEO project id\n" + CLEO_ID + "\n");
  const folder = realpathSync(project);
  const leases = new IdentityLeases(n.store);
  n.registerAgent("boss");
  const tokens = new Map<string, string>();
  /** A live session of agent holding its own lease; every named agent here is a member of the project. */
  const bind = (agent: string, session: string, cli = "codex") => {
    n.registerAgent(agent);
    const h = bindWakeLease(n, { agent, cli, session_id: session, pid: process.pid });
    noteProject(n.store, agent, folder, true);
    tokens.set(agent, h.token);
    return h;
  };
  let owner: ReturnType<typeof unlockOwnerKey> | null = null;
  const designate = (agent: string, offsetMs = 0) => {
    owner ??= unlockOwnerKey(home, PASS);
    const rec = makeLead({ project: folder, agent, host: "alpha", ownerPub: owner.publicKey, now: new Date(Date.now() + offsetMs) });
    return storeLead(n, rec, signData(owner.privateKey, canonical(rec)));
  };
  const revoke = (id: string) => { const rv = makeLeadRevocation(id, owner!.publicKey); revokeLead(n, rv, signData(owner!.privateKey, canonical(rv))); };
  const mail = (to: string[], extra: Record<string, unknown> = {}) => sendLeased(n, { from: "boss", to, subject: "please review", body: "secret project body", kind: "request", project: folder, ...extra } as never);
  const send = (to: string[], extra: Record<string, unknown> = {}) => mail(to, extra).envelope;
  /** The mail lines of one hook event of agent's session. */
  const lines = (agent: string, session: string, event: "prompt" | "post-tool" = "prompt") => hookMailLines(n, "codex", event, agent, session, { prompt: "continue" });
  const held = <T>(agent: string, fn: () => T): T => leases.withHeldRead(agent, tokens.get(agent)!, fn);
  /** Notice ids of project mail, in the order a hook lists them. */
  const slotIds = (...msgs: { id: string }[]) => msgs.map((m) => SLOT + ":" + m.id).sort();
  const copies = (id: string) => n.store.db.prepare("SELECT agent FROM deliveries WHERE msg_id=?").all(id).map((r) => r.agent);
  const woke = (session: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).filter((l) => l.includes(session));
  const stopReason = (agent: string, session: string): string => { const out = stopDecision(n, "codex", agent, session, false); return out ? String(JSON.parse(out).reason) : ""; };
  return { n, home, folder, leases, tokens, bind, designate, revoke, mail, send, lines, held, slotIds, copies, woke, stopReason };
}

test("T1166 AC1: project mail is in the live lead's inbox, counts in its hook line, continues its Stop and wakes it like direct mail", async (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-sess"); f.bind(WORKER, "worker-sess");
  const mine = f.send([LEAD], { subject: "mine" });
  const before = f.lines(LEAD, "s0");
  assert.match(before[0]!, /^\[mbx\] 1 unread/);
  assert.doesNotMatch(before.join("\n"), /for project/);
  f.designate(LEAD);
  assert.deepEqual(f.lines(LEAD, "s1"), before, "leading a project whose mailbox is empty changes no byte of the notice");

  const a = f.send(["agentmbx"]), b = f.send(["agentmbx"]);
  assert.deepEqual(f.copies(a.id), [SLOT], "stored once, in the project mailbox");
  assert.deepEqual(unreadNoticeIds(f.n, LEAD), [LEAD + ":" + mine.id, ...f.slotIds(a, b)], "its own mail first, then the project's");
  // The wake: one hint for the lead's own mail and the project's, and nobody else is woken.
  assert.deepEqual((await dispatchWakes(f.n)).map((o) => o.agent), [LEAD]);
  assert.equal(f.woke("lead-sess").length, 1); assert.equal(f.woke("worker-sess").length, 0);
  // The hook line: said apart from its own mail, once per new id on a prompt, on every new arrival after a tool call.
  assert.match(f.lines(LEAD, "s1")[0]!, /^\[mbx\] 1 unread · 2 unread for project agentmbx/);
  assert.deepEqual(f.lines(LEAD, "s1").filter((l) => /unread/.test(l)), [], "the same ids are not told twice");
  assert.match(f.lines(LEAD, "s1", "post-tool")[0]!, /^\[mbx\] 1 unread · 2 unread for project agentmbx/);
  f.n.setDelivery(mine.id, LEAD, "read"); f.n.setDelivery(mine.id, LEAD, "acked");
  assert.match(f.lines(LEAD, "s2")[0]!, /^\[mbx\] 2 unread for project agentmbx/, "with no mail of its own the line names the project alone");
  // The inbox section, inside the lead's own lease.
  const sections = f.held(LEAD, () => f.n.projectInboxes(LEAD));
  assert.deepEqual(sections.map((s) => [s.project.slot, s.unread, s.messages.map((m) => m.id).sort()]), [[SLOT, 2, [a.id, b.id].sort()]]);
  // The Stop hook continues the turn for it, naming the project, once.
  const reason = f.stopReason(LEAD, "lead-sess");
  assert.match(reason, /^\[mbx\] 2 new: .*\(project agentmbx\) Before stopping: read, act, reply, ack\.$/);
  assert.ok(reason.includes(a.id) && reason.includes(b.id));
  assert.equal(reason.includes("secret project body"), false, "never the body");
  assert.equal(f.stopReason(LEAD, "lead-sess"), "", "and does not repeat it");
});

test("T1166 AC2: the sender's receipt names the lead who has the project's mail, or says that nobody has read it yet", (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-sess");
  f.designate(LEAD);
  const receipt = () => { const sent = f.mail(["agentmbx"]); return recipientReceipts(f.n, sent.envelope.id, sent.targets)[0]!; };
  const live = receipt();
  assert.match(live.state, /^live-/);
  assert.match(live.detail, /^addressed to the project mailbox agentmbx; project mailbox agentmbx, read by its lead agentmbx-lead: held by /);
  // A lead with no session: the mail waits, and the receipt does not call that read.
  f.n.registerAgent(SECOND);
  const rec = f.designate(SECOND, 2_000);
  const away = receipt();
  assert.equal(away.state, "queued-no-holder");
  assert.match(away.detail, /^addressed to the project mailbox agentmbx; queued durably: /);
  assert.match(away.detail, /agentmbx-second/, "it names the lead it waits for");
  assert.match(away.detail, /nobody has opened it yet/);
  // No lead at all.
  f.revoke(rec.id);
  const vacant = receipt();
  assert.equal(vacant.state, "queued-no-holder");
  assert.match(vacant.detail, /queued durably: .*it waits here until the project's lead reconnects or a lead is appointed; .*nobody has opened it yet/);
  assert.doesNotMatch(vacant.detail, /held by|\bwas read\b|\bhas read\b/);
});

test("T1166 AC3: a new lead gets the waiting project mail when it takes the seat, the old one hears nothing more, nothing is delivered twice", async (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-sess"); f.bind(SECOND, "second-sess");
  f.designate(LEAD);
  const a = f.send(["agentmbx"]), b = f.send(["agentmbx"]), c = f.send(["agentmbx"]);
  assert.match(f.lines(LEAD, "lead-sess")[0]!, /^\[mbx\] 3 unread for project agentmbx/);
  assert.deepEqual(f.lines(SECOND, "second-sess"), [], "not the lead yet: nothing");
  // The first lead reads two of them and answers one. Neither is acked.
  for (const m of [a, b]) f.n.setDelivery(m.id, SLOT, "read", "read by lead " + LEAD);
  f.leases.withHeld(LEAD, f.tokens.get(LEAD)!, () => f.n.send({ from: LEAD, to: ["boss"], kind: "reply", reply_to: a.id, thread: a.thread, subject: "re: please review", body: "done" }));

  f.designate(SECOND, 2_000); // the owner signs a different lead
  // The old lead: no id, no line, no continuation, no reminder.
  assert.deepEqual(unreadNoticeIds(f.n, LEAD), []);
  assert.deepEqual(f.lines(LEAD, "lead-sess"), []); assert.deepEqual(f.lines(LEAD, "lead-sess", "post-tool"), []);
  assert.equal(f.stopReason(LEAD, "lead-sess"), "");
  // The new lead: the unread one in its next notice, once; its Stop and its wake carry the same single row.
  assert.deepEqual(unreadNoticeIds(f.n, SECOND), f.slotIds(c));
  assert.match(f.lines(SECOND, "second-sess")[0]!, /^\[mbx\] 1 unread for project agentmbx/);
  assert.deepEqual(f.lines(SECOND, "second-sess"), [], "told once");
  assert.deepEqual((await dispatchWakes(f.n)).map((o) => o.agent), [SECOND]);
  assert.equal(f.woke("second-sess").length, 1); assert.equal(f.woke("lead-sess").length, 0);
  const reason = f.stopReason(SECOND, "second-sess");
  assert.ok(reason.includes(c.id) && /\(project agentmbx\)/.test(reason), reason);
  assert.equal(reason.includes(a.id) || reason.includes(b.id), false, "mail the project already read is not new again");
  for (const m of [a, b, c]) assert.deepEqual(f.copies(m.id), [SLOT], "one delivery per message: the seat moved, the mail did not");
  // Work the project read and nobody answered is named again to whoever leads now; the answered one is not.
  const later = Date.now() + REMIND_AFTER_MS + 1_000;
  const due = unansweredReminder(f.n, SECOND, "codex:second-sess", later, [SLOT]);
  assert.match(due ?? "", /^\[mbx\] 1 unanswered: /); assert.ok(due!.includes(b.id)); assert.equal(due!.includes(a.id), false);
  assert.equal(unansweredReminder(f.n, LEAD, "codex:lead-sess", later), null);
});

test("T1166 AC4: another named agent of the same project gets no count, no continuation, no reminder and no wake for project mail", async (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-sess"); f.bind(WORKER, "worker-sess");
  f.designate(LEAD);
  const req = f.send(["agentmbx"]);
  assert.deepEqual(unreadNoticeIds(f.n, WORKER), []);
  assert.deepEqual(f.lines(WORKER, "worker-sess"), []); assert.deepEqual(f.lines(WORKER, "worker-sess", "post-tool"), []);
  assert.equal(f.n.newCount(WORKER), 0);
  assert.deepEqual(f.held(WORKER, () => f.n.projectInboxes(WORKER)), []);
  assert.equal(f.stopReason(WORKER, "worker-sess"), "");
  f.n.setDelivery(req.id, SLOT, "read", "read by lead " + LEAD);
  assert.equal(unansweredReminder(f.n, WORKER, "codex:worker-sess", Date.now() + REMIND_AFTER_MS + 1_000), null);
  const next = f.send(["agentmbx"]);
  assert.deepEqual((await dispatchWakes(f.n)).map((o) => o.agent), [LEAD]);
  assert.deepEqual(f.copies(next.id), [SLOT]);
  assert.equal(f.woke("worker-sess").length, 0);
  assert.deepEqual(f.copies(req.id), [SLOT], "no copy under any member's name");
});

test("T1166: an agent that leads nothing pays one statement for the project lookup, however many project mailboxes the host has", (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-sess"); f.bind(WORKER, "worker-sess");
  f.designate(LEAD);
  f.send(["agentmbx"]);
  let count = 0;
  const proto = StatementSync.prototype as unknown as Record<string, (...a: unknown[]) => unknown>, saved = { ...proto };
  const methods = ["get", "all", "run", "iterate"].filter((m) => typeof saved[m] === "function");
  for (const m of methods) proto[m] = function (this: unknown, ...a: unknown[]) { count++; return saved[m]!.apply(this, a); };
  t.after(() => { for (const m of methods) proto[m] = saved[m]!; });
  const cost = (fn: () => unknown) => { const before = count; fn(); return count - before; };
  assert.equal(cost(() => assert.deepEqual(projectNoticeBoxes(f.n, WORKER), [])), 1, "a project member that is not the lead");
  assert.ok(cost(() => assert.deepEqual(projectNoticeBoxes(f.n, LEAD), [{ slot: SLOT, label: "agentmbx" }])) > 1, "the lead takes the verified lookup");
});

test("T1166: the real Claude hooks tell the lead about project mail (post-tool marker, prompt fast path, session start) and no one else", { timeout: 180_000 }, (t) => {
  const f = fixture(t);
  f.bind(LEAD, "lead-claude", "claude"); f.bind(WORKER, "worker-claude", "claude");
  f.designate(LEAD);
  const hook = (event: string, sid: string, extra: Record<string, unknown> = {}): string => {
    const out = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", event, "--cli", "claude"], {
      input: JSON.stringify({ session_id: sid, cwd: process.cwd(), prompt: "continue", tool_name: "Bash", ...extra }), encoding: "utf8", timeout: 30_000,
      env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1", MBX_AGENT: "unrelated" } }).stdout;
    try { return String(JSON.parse(out).hookSpecificOutput.additionalContext ?? ""); } catch { return out.trim(); }
  };
  const marker = (sid: string) => { try { return readFileSync(posttoolMarkerPath(f.home, "claude", sid), "utf8"); } catch { return null; } };
  for (const sid of ["lead-claude", "worker-claude"]) { hook("prompt", sid); assert.doesNotMatch(hook("prompt", sid), /unread|project agentmbx/, "quiet with no mail"); }
  assert.ok(readdirSync(join(f.home, "hook-state")).length, "the read-only fast path is answering these prompts");

  const leadMark = marker("lead-claude"), workerMark = marker("worker-claude");
  f.send(["agentmbx"]);
  assert.notEqual(marker("lead-claude"), leadMark, "the lead's post-tool hook is told to look again");
  assert.equal(marker("worker-claude"), workerMark, "a member's is not");
  assert.match(hook("post-tool", "lead-claude"), /^\[mbx\] 1 unread for project agentmbx/);
  assert.match(hook("prompt", "lead-claude"), /^\[mbx\] 1 unread for project agentmbx/m, "the fast path hands project mail to the full hook");
  assert.doesNotMatch(hook("prompt", "lead-claude"), /unread/, "and it is told once");
  assert.match(hook("session-start", "lead-claude", { source: "resume" }), /^\[mbx\] 1 unread for project agentmbx$/m);
  for (const text of [hook("post-tool", "worker-claude"), hook("prompt", "worker-claude"), hook("session-start", "worker-claude", { source: "resume" })])
    assert.doesNotMatch(text, /unread|project agentmbx/, text);
});
