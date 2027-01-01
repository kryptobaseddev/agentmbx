// T756: stalled work mail alerts the stuck agent's project lead (desktop notices stay off by owner decision).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, signData } from "../src/crypto.ts";
import { moveUnread } from "../src/identity-cleanup.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { noteProject } from "../src/registry.ts";
import { alertLeadOfStall, dispatchWakes, flagUntakenWakes, STALL_ALERT_MS, UNTAKEN_AFTER_MS, type PendingRow } from "../src/wake.ts";
import { untakenWakeWarnings } from "../src/liveness.ts";
import { receiptLine, recipientReceipts } from "../src/receipts.ts";
import { rememberClaudeDir } from "../src/answer-wait.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

function world(t: TestContext) {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-t756-")), { host: "testhost", bind: "127.0.0.1", port: 0 });
  createOwnerKey(n.home, "test-only-passphrase");
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  t.after(() => { n.close(); rmSync(n.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const dir = join(n.home, "alpha");
  mkdirSync(join(dir, ".cleo"), { recursive: true });
  writeFileSync(join(dir, ".cleo", "project-id"), "# CLEO project id: write once, commit it\n071b70b3-551d-44bb-b993-1e84bfa2fe09\n");
  const A = realpathSync(dir);
  for (const name of ["alpha-lead", "alpha-worker"]) { n.registerAgent(name); noteProject(n.store, name, A, true); }
  const rec = makeLead({ project: A, agent: "alpha-lead", host: n.host, ownerPub: owner.publicKey });
  storeLead(n, rec, signData(owner.privateKey, canonical(rec)));
  const pending = (kind: "request" | "task" | "status") => {
    const id = n.send({ from: "boss", to: ["alpha-worker"], subject: "secret-subject", body: "secret-body", kind }).envelope.id;
    return { ...n.message(id, "alpha-worker")!, agent: "alpha-worker" } as PendingRow;
  };
  const alerts = () => (n.store.db.prepare("SELECT m.envelope FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='alpha-lead'").all() as { envelope: string }[])
    .map(r => JSON.parse(r.envelope) as { kind: string; subject: string; body: string });
  return { n, pending, alerts };
}

test("T756: stalled request mail alerts the project lead once per window, with ids and no content", (t) => {
  const { n, pending, alerts } = world(t);
  const row = pending("request");
  assert.equal(alertLeadOfStall(n, "alpha-worker", [row]), "alpha-lead");
  const [a] = alerts();
  assert.equal(a.kind, "alert");
  assert.match(a.body, new RegExp(row.id));
  assert.ok(!a.body.includes("secret-subject") && !a.body.includes("secret-body"), "no subject or body of the stuck mail");
  assert.equal(alertLeadOfStall(n, "alpha-worker", [pending("task")]), null, "throttled inside the window");
  assert.equal(alertLeadOfStall(n, "alpha-worker", [pending("task")], Date.now() + STALL_ALERT_MS + 1), "alpha-lead", "alerts again after it");
});

test("T756: status mail and the lead's own mail never alert", (t) => {
  const { n, pending, alerts } = world(t);
  assert.equal(alertLeadOfStall(n, "alpha-worker", [pending("status")]), null);
  assert.equal(alertLeadOfStall(n, "alpha-lead", [{ ...pending("request"), agent: "alpha-lead" }]), null);
  assert.equal(alerts().length, 0);
});

test("T801 (B6): a woken work message left unread past the threshold is marked untaken, alerts the lead, and clears on read", (t) => {
  const { n, pending, alerts } = world(t);
  const work = pending("request"), note = pending("status");
  const woken = new Date(Date.now() - UNTAKEN_AFTER_MS - 60_000).toISOString();
  // A session wake reached both (state notified, no note), long enough ago.
  n.store.db.prepare("UPDATE deliveries SET state='notified', note=NULL, updated_at=? WHERE agent='alpha-worker'").run(woken);
  const fresh = pending("task");
  n.store.db.prepare("UPDATE deliveries SET state='notified', note=NULL, updated_at=? WHERE msg_id=?").run(new Date().toISOString(), fresh.id);
  assert.deepEqual(flagUntakenWakes(n), [{ agent: "alpha-worker", count: 1 }]);
  const noteOf = (id: string) => (n.store.db.prepare("SELECT note FROM deliveries WHERE msg_id=? AND agent='alpha-worker'").get(id) as { note: string | null }).note;
  assert.equal(noteOf(work.id), "untaken");
  assert.equal(noteOf(note.id), null, "status mail never counts");
  assert.equal(noteOf(fresh.id), null, "a recent wake is still within its window");
  const [alert] = alerts();
  assert.match(alert.subject, /^Mail not taken up: alpha-worker was woken/, "nobody says whether it waits, so it is not called stuck");
  assert.match(alert.body, /may be stuck; it is unknown whether it waits for an answer from its person/);
  assert.match(alert.body, new RegExp(work.id));
  assert.ok(!alert.body.includes("secret-body"));
  assert.match(receiptLine({ address: "alpha-worker@testhost", state: "notified", note: "untaken", updated_at: woken } as never), /untaken \(a session was woken/);
  assert.deepEqual(flagUntakenWakes(n), [], "flagged once");
  n.markRead([{ id: work.id }], "alpha-worker");
  assert.equal(noteOf(work.id), null, "reading it clears untaken");
});

test("T1184: a session that waits for its person is reported as waiting since when, and a real stall is still reported", (t) => {
  const { n, pending, alerts } = world(t), agent = "alpha-worker", dir = join(n.home, "claude-profile");
  n.syncOwner();
  bindWakeLease(n, { agent, cli: "claude", session_id: "thread-1", pid: process.pid });
  rememberClaudeDir(n.store, process.pid, { CLAUDE_CONFIG_DIR: dir }, n.home);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const since = Date.now() - 40 * 60_000, procStart = inspectLeaseProcess(process.pid).start;
  const status = (o: Record<string, unknown>) => writeFileSync(join(dir, "sessions", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: "thread-1", procStart, statusUpdatedAt: since, ...o }));
  const work = pending("request");
  n.store.db.prepare("UPDATE deliveries SET state='notified', note=NULL WHERE msg_id=?").run(work.id);
  status({ status: "waiting", waitingFor: "input needed" });
  assert.deepEqual(flagUntakenWakes(n, Date.now() + UNTAKEN_AFTER_MS + 1), [{ agent, count: 1 }]);
  const [a] = alerts();
  assert.equal(a.subject, "Waiting for its person: alpha-worker has unread work");
  assert.match(a.body, new RegExp(`${work.id}.*waiting for an answer from its person since ${new Date(since).toISOString().slice(0, 19)}Z`));
  assert.doesNotMatch(a.subject + a.body, /stuck/i);
  assert.match(untakenWakeWarnings(n).get(agent)!, /untaken .*waiting for an answer from its person since/);
  assert.equal(alertLeadOfStall(n, agent, [pending("task")], Date.now(), "stalled"), null, "one per window");
  status({ status: "idle" });
  assert.equal(alertLeadOfStall(n, agent, [pending("task")], Date.now(), "untaken"), "alpha-lead", "the wait does not hold back a real stall");
  assert.match(alerts()[1].subject, /^Stuck session: alpha-worker/);
  assert.match(untakenWakeWarnings(n).get(agent)!, /the session may be stuck/);
});

test("T1184: a session that hangs after its question was answered is reported as stuck, once, for the mail flagged during the wait", (t) => {
  const { n, pending, alerts } = world(t), agent = "alpha-worker", dir = join(n.home, "claude-profile"), MIN = 60_000;
  n.syncOwner();
  bindWakeLease(n, { agent, cli: "claude", session_id: "thread-1", pid: process.pid });
  rememberClaudeDir(n.store, process.pid, { CLAUDE_CONFIG_DIR: dir }, n.home);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const procStart = inspectLeaseProcess(process.pid).start;
  const status = (o: Record<string, unknown>) => writeFileSync(join(dir, "sessions", `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: "thread-1", procStart, statusUpdatedAt: Date.now() - 40 * MIN, ...o }));
  const work = pending("request"), subjects = () => alerts().map((a) => a.subject.split(":")[0]);
  n.store.db.prepare("UPDATE deliveries SET state='notified', note=NULL WHERE msg_id=?").run(work.id);
  // Anchor the synthetic timeline to the stored notification; creating the
  // work can take more than 1 ms after the earlier process probe on CI.
  const notification = n.store.db.prepare("SELECT updated_at FROM deliveries WHERE msg_id=? AND agent=?").get(work.id, agent) as { updated_at: string };
  const T = Date.parse(notification.updated_at) + UNTAKEN_AFTER_MS + 1;
  assert.ok(Number.isFinite(T), "fixture has a persisted notification timestamp");
  const open = { status: "waiting", waitingFor: "input needed" };
  status(open);
  assert.deepEqual(flagUntakenWakes(n, T - 2), [], "before the exact cutoff, not untaken yet");
  assert.deepEqual(flagUntakenWakes(n, T), [{ agent, count: 1 }]);
  flagUntakenWakes(n, T + 40 * MIN);
  assert.deepEqual(subjects(), ["Waiting for its person"], "a long wait is not repeated for the same mail");
  status({ status: "busy" });
  flagUntakenWakes(n, T + 41 * MIN);
  flagUntakenWakes(n, T + 50 * MIN);
  assert.equal(alerts().length, 1, "it gets time to read its mail");
  status(open); flagUntakenWakes(n, T + 51 * MIN); // a second question starts the time over
  status({ status: "busy" }); flagUntakenWakes(n, T + 52 * MIN);
  flagUntakenWakes(n, T + 60 * MIN);
  assert.equal(alerts().length, 1);
  assert.deepEqual(flagUntakenWakes(n, T + 68 * MIN), []);
  assert.deepEqual(subjects(), ["Waiting for its person", "Stuck session"]);
  assert.ok(alerts()[1].body.includes(work.id));
  flagUntakenWakes(n, T + 120 * MIN);
  assert.equal(alerts().length, 2, "once");
  assert.equal(n.store.get("waited:alpha-worker"), undefined);
});

test("a live channel heartbeat never turns untaken work back into new mail", (t) => {
  const { n, pending, alerts } = world(t);
  const agent = "alpha-worker";
  const mcp = { agent, cli: "claude", pid: process.pid, session_id: "mcp-123", session_key: "channel-a", channel: true };
  const hook = { agent, cli: "claude", pid: process.pid, session_id: "real-thread" };
  n.bindSession(mcp);
  n.bindSession(hook);
  const work = pending("request");
  const state = (id: string) => n.store.db.prepare("SELECT state, note FROM deliveries WHERE msg_id=? AND agent=?").get(id, agent);
  const notified = (id: string, note: string | null) => n.store.db.prepare("UPDATE deliveries SET state='notified', note=? WHERE msg_id=? AND agent=?").run(note, id, agent);
  notified(work.id, null);
  const later = Date.now() + UNTAKEN_AFTER_MS + 1;
  assert.deepEqual(flagUntakenWakes(n, later), [{ agent, count: 1 }]);
  const fresh = pending("task"), stalled = pending("request"), desktop = pending("request");
  notified(stalled.id, "stalled");
  notified(desktop.id, "desktop");
  for (const bind of [mcp, hook, mcp]) {
    n.bindSession(bind);
    assert.deepEqual({ ...state(work.id) }, { state: "notified", note: "untaken" });
    assert.deepEqual(flagUntakenWakes(n, later + UNTAKEN_AFTER_MS + 1), []);
  }
  assert.equal(alerts().length, 1);
  for (const row of [fresh, stalled, desktop]) assert.deepEqual({ ...state(row.id) }, { state: "delivered", note: null });
  n.markRead([{ id: work.id }], agent);
  assert.deepEqual({ ...state(work.id) }, { state: "read", note: null });
  assert.equal(state(fresh.id)?.state, "delivered");
});

test("untaken mail retries when the wake target changes", (t) => {
  const { n, pending } = world(t);
  const agent = "alpha-worker";
  const binding = { agent, cli: "codex", pid: process.pid, session_id: "first", session_key: "key-a" };
  n.bindSession(binding);
  const work = pending("request");
  const state = () => n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(work.id, agent)?.state;
  for (const next of [{ ...binding, session_id: "second" }, { ...binding, session_id: "third", session_key: "key-b" }]) {
    n.store.db.prepare("UPDATE deliveries SET state='notified', note='untaken' WHERE msg_id=? AND agent=?").run(work.id, agent);
    n.bindSession(binding);
    assert.equal(state(), "notified");
    n.bindSession(next);
    assert.equal(state(), "delivered");
    Object.assign(binding, next);
  }
});

test("T922: a rotated MCP key does not replay 198 untaken requests on the same live Codex thread", t => {
  const { n, pending } = world(t);
  const agent = "alpha-worker";
  const session = { agent, cli: "codex", pid: process.pid, session_id: "real-thread" };
  n.bindSession({ ...session, session_key: "old", mcp_pid: process.pid });
  // T913: direct work, not a forward: imported backlog is never flagged untaken at all (test/forward-provenance.test.ts).
  for (let i = 0; i < 198; i++) {
    n.send({ from: "boss", to: [agent], subject: "work", body: "fixture", kind: "request" });
  }
  n.store.db.prepare("UPDATE deliveries SET state='notified',note=NULL WHERE agent=?").run(agent);
  const later = Date.now() + UNTAKEN_AFTER_MS + 1;
  assert.deepEqual(flagUntakenWakes(n, later), [{ agent, count: 198 }]);
  const fresh = pending("task");
  const check = () => {
    const ids = n.store.db.prepare("SELECT msg_id FROM deliveries WHERE agent=? AND state='delivered'").all(agent);
    assert.deepEqual(ids.map(row => row.msg_id), [fresh.id]);
    assert.equal(n.store.db.prepare("SELECT count(*) n FROM deliveries WHERE agent=? AND state='notified' AND note='untaken'").get(agent)?.n, 198);
  };
  n.bindSession({ ...session, session_key: "new", mcp_pid: process.pid });
  check();
  // A replacement shim can start out with a provisional id after its predecessor exits.
  n.store.set("mcp-process:new", JSON.stringify({ pid: process.pid, start: "previous-process" }));
  n.bindSession({ ...session, session_id: "mcp-reexec", session_key: "restarted", mcp_pid: process.pid });
  n.bindSession(session);
  assert.deepEqual(flagUntakenWakes(n, later + UNTAKEN_AFTER_MS + 1), []);
  check();
});

test("T922: self-sent forwarded mail stays unread without a push or an untaken alert", async t => {
  const { n, alerts } = world(t);
  const agent = "alpha-worker";
  const id = n.send({ from: agent, to: ["previous"], subject: "work", body: "fixture", kind: "request" }).envelope.id;
  moveUnread(n, "previous", agent, { authority: "owner", route: false });
  const row = n.message(id, agent)!;
  assert.equal(n.wantsWake(agent, row), false);
  assert.equal(n.wantsWake("other-worker", row), true);
  n.syncOwner();
  bindWakeLease(n, { agent, cli: "codex", session_id: "real-thread", pid: process.pid });
  const [receipt] = recipientReceipts(n, id, [{ to: agent, name: agent }]);
  assert.equal(receipt.state, "live-next-prompt");
  assert.match(receipt.detail, /self-sent/);
  assert.deepEqual(await dispatchWakes(n), []);
  assert.deepEqual(flagUntakenWakes(n, Date.now() + UNTAKEN_AFTER_MS + 1), []);
  assert.equal(alerts().length, 0);
  // T913: forwarded mail is imported backlog, which the dispatcher never touches, so it stays delivered (unread).
  assert.equal(n.inbox(agent).some(m => m.id === id && m.state === "delivered"), true);
});

test("T922: a reused provider PID with the same thread id still gets an untaken retry", t => {
  const { n, pending } = world(t);
  const agent = "alpha-worker";
  const session = { agent, cli: "codex", pid: process.pid, session_id: "real-thread", session_key: "old" };
  n.bindSession(session);
  const work = pending("request");
  n.store.db.prepare("UPDATE deliveries SET state='notified',note='untaken' WHERE msg_id=?").run(work.id);
  n.store.db.prepare("UPDATE sessions SET pid_start='previous-process' WHERE agent=?").run(agent);
  n.bindSession({ ...session, session_key: "new" });
  assert.equal(n.inbox(agent).find(m => m.id === work.id)?.state, "delivered");
});
