// T1175: a session that waits for its person is shown as such, and a harness that does not say so is unknown, never waiting.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerWait, rememberClaudeDir } from "../src/answer-wait.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";
import { MbxNode } from "../src/node.ts";
import { ANSWER_WAIT_AFTER_MS, runAnswerWaitNotices } from "../src/receipt-push.ts";
import { deliveryReceipts, receiptLine } from "../src/receipts.ts";
import { explainWake, formatWakeExplanation } from "../src/wake-explain.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const MIN = 60_000;
function world(t: TestContext, cli = "claude") {
  const home = mkdtempSync(join(tmpdir(), "mbx-answer-wait-")), dir = join(home, "claude-profile");
  const n = new MbxNode(home, { host: "alpha", bind: "127.0.0.1", port: 0 });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  mkdirSync(join(dir, "sessions"), { recursive: true });
  for (const name of ["boss", "worker"]) n.registerAgent(name);
  const lease = bindWakeLease(n, { agent: "worker", cli, session_id: "thread-1", pid: process.pid });
  rememberClaudeDir(n.store, process.pid, { CLAUDE_CONFIG_DIR: dir }, home);
  const start = inspectLeaseProcess(process.pid).start;
  const since = Date.now() - 10 * MIN;
  const status = (o: Record<string, unknown>) => writeFileSync(join(dir, "sessions", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: "thread-1", procStart: start, statusUpdatedAt: since, ...o }));
  const request = (from = "boss") => n.send({ from, to: ["worker"], kind: "request", subject: "s", body: "b" }).envelope.id;
  const receipt = (id: string) => deliveryReceipts(n, n.message(id)!).find((r) => r.address === "worker@alpha")!;
  const notices = () => n.store.db.prepare("SELECT m.kind, m.subject, m.body FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='boss' AND m.from_addr='mbx@alpha' ORDER BY m.id")
    .all() as { kind: string; subject: string; body: string }[];
  return { n, lease, since, status, request, receipt, notices };
}

test("AC1: an open dialog is named by doctor wake and by the receipt of an unread message, with since when", (t) => {
  const w = world(t), id = w.request(), since = new Date(w.since).toISOString();
  for (const waitingFor of ["permission prompt", "input needed", "sandbox request"]) {
    w.status({ status: "waiting", waitingFor });
    assert.deepEqual(answerWait(w.n, "worker"), { state: "waiting", since });
  }
  assert.match(formatWakeExplanation(explainWake(w.n, "worker")), new RegExp(`waiting for an answer from its person since ${since.slice(0, 19)}Z`));
  assert.deepEqual(w.receipt(id).waiting, { state: "waiting", since });
  assert.match(receiptLine(w.receipt(id)), /waiting for an answer from its person since/);
  w.n.markRead([{ id }], "worker");
  assert.equal(w.receipt(id).waiting, undefined, "a read message is not held up");
});

test("AC1: the state ends with the dialog, the conversation, the process and the lease", (t) => {
  const w = world(t), id = w.request();
  for (const status of ["busy", "idle"]) {
    w.status({ status });
    assert.deepEqual(answerWait(w.n, "worker"), { state: "not-waiting" });
    assert.equal(w.receipt(id).waiting, undefined);
  }
  const open = { status: "waiting", waitingFor: "input needed" };
  for (const stale of [{ sessionId: "thread-0" }, { procStart: "Sat Jan  3 05:03:22 2026" }, { waitingFor: "dialog open" }, { waitingFor: undefined },
    { statusUpdatedAt: undefined }, { statusUpdatedAt: Date.now() + 60 * MIN }, { status: undefined }, { status: "shell" }]) {
    w.status({ ...open, ...stale });
    assert.equal(answerWait(w.n, "worker").state, "unknown", JSON.stringify(stale));
  }
  w.status({ ...open, status: "shell" });
  assert.match(JSON.stringify(answerWait(w.n, "worker")), /neither yes nor no/, "a state we do not know is not blamed on the version");
  w.status(open);
  assert.equal(answerWait(w.n, "worker").state, "waiting");
  // another conversation holds the mailbox now: this one, still bound and still waiting, does not answer for it
  const holder = (id: string) => w.n.store.db.prepare("UPDATE identity_leases SET session_id=? WHERE name='worker'").run(id);
  holder("thread-2");
  assert.equal(answerWait(w.n, "worker").state, "unknown");
  holder("thread-1");
  assert.equal(answerWait(w.n, "worker").state, "waiting");
  w.lease.release();
  assert.equal(answerWait(w.n, "worker").state, "unknown");
});

test("AC3: a harness that does not tell is unknown, never waiting, and nobody is notified", (t) => {
  for (const cli of ["codex", "kimi", "opencode", "grok", "hermes"]) {
    const w = world(t, cli), id = w.request();
    w.status({ status: "waiting", waitingFor: "input needed" }); // another harness's file proves nothing about this one
    const got = answerWait(w.n, "worker");
    assert.equal(got.state, "unknown", cli);
    assert.match(formatWakeExplanation(explainWake(w.n, "worker")), new RegExp(`unknown whether it waits for an answer from its person .*${cli}`));
    assert.equal(w.receipt(id).waiting, undefined);
    w.n.store.db.prepare("UPDATE deliveries SET state='notified', note='untaken' WHERE msg_id=? AND agent='worker'").run(id);
    assert.match(receiptLine(w.receipt(id)), /untaken .*unknown whether it waits for an answer/);
    assert.deepEqual(runAnswerWaitNotices(w.n, Date.now() + ANSWER_WAIT_AFTER_MS + MIN), []);
  }
});

test("AC2: the sender of an unread request is told once per message, quietly and within the budget", (t) => {
  const w = world(t), first = w.request(), T = Date.now() + ANSWER_WAIT_AFTER_MS + MIN;
  w.request("mbx"); w.request("owner");
  w.n.send({ from: "boss", to: ["worker"], kind: "status", subject: "s", body: "asks nothing" });
  w.status({ status: "waiting", waitingFor: "input needed" });
  assert.deepEqual(runAnswerWaitNotices(w.n, Date.now()), [], "a fresh request is not reported");
  assert.deepEqual(runAnswerWaitNotices(w.n, T), ["boss@alpha"]);
  const [a] = w.notices();
  assert.equal(a.kind, "status", "never wakes and never escalates to the owner");
  assert.match(a.body, new RegExp(`- ${first} to worker@alpha, waiting since`));
  assert.deepEqual(runAnswerWaitNotices(w.n, T + 20 * MIN), [], "once per message");
  const second = w.request();
  assert.deepEqual(runAnswerWaitNotices(w.n, T + 10 * MIN), [], "inside the 15 minutes of the budget it is held back");
  assert.deepEqual(runAnswerWaitNotices(w.n, T + 20 * MIN), ["boss@alpha"], "and told later, while it is still true");
  assert.equal(w.notices().length, 2);
  assert.ok(w.notices()[1].body.includes(second) && !w.notices()[1].body.includes(first));
  w.request();
  w.status({ status: "busy" });
  assert.deepEqual(runAnswerWaitNotices(w.n, T + 60 * MIN), [], "answered: nothing to tell");
  w.status({ status: "waiting", waitingFor: "input needed" });
  w.n.store.set("answer-wait-told:old:worker", new Date(T - 3 * 24 * 60 * MIN).toISOString());
  assert.deepEqual(runAnswerWaitNotices(w.n, T + 60 * MIN), ["boss@alpha"]);
  assert.equal(w.n.store.get("answer-wait-told:old:worker"), undefined, "old markers go");
  assert.equal((w.n.store.db.prepare("SELECT count(*) c FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='owner' AND m.from_addr='mbx@alpha'").get() as { c: number }).c, 0);
});
