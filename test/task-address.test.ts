// T497: mail to task:<id> reaches every live persona on that task, and only those.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnvelope, capsNeeded, type Envelope, signEnvelope } from "../src/envelope.ts";
import { MbxNode } from "../src/node.ts";
import { refreshDirectory } from "../src/http.ts";
import { canonical, signData } from "../src/crypto.ts";
import { setSessionPresence } from "../src/presence.ts";
import { noteProject } from "../src/registry.ts";
import { assertKnownRecipients, recipientReceipts } from "../src/receipts.ts";
import { SCHEMA_VERSION } from "../src/store.ts";

process.env.MBX_NO_DESKTOP = "1";

function world(t: { after: (fn: () => void) => void }, host = "alpha") {
  const home = mkdtempSync(join(tmpdir(), "mbx-task-"));
  const n = new MbxNode(home, { host });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const project = (folder: string, id: string) => {
    const dir = join(home, folder);
    mkdirSync(join(dir, ".cleo"), { recursive: true });
    writeFileSync(join(dir, ".cleo", "project-id"), id);
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), '[remote "origin"]\nurl = https://github.com/example/' + id + '.git\n');
    return dir;
  };
  const oak = project("oak", "oak-001"), elm = project("elm", "elm-002");
  const bind = (agent: string, sessionId: string, cwd = oak) => {
    n.bindSession({ agent, cli: "grok", session_id: sessionId, pid: process.pid, cwd });
    noteProject(n.store, agent, cwd, true);
  };
  noteProject(n.store, "boss", oak, true);
  return { n, bind, project, oak, elm };
}

test("task: reaches every live persona on that task and names each in the receipts", (t) => {
  const { n, bind } = world(t);
  bind("on-task", "s-on");
  bind("also", "s-also");
  bind("other", "s-other");
  setSessionPresence(n, { cli: "grok", sessionId: "s-on", task: "T497", lane: "implementation" });
  setSessionPresence(n, { cli: "grok", sessionId: "s-also", task: "T497" });
  setSessionPresence(n, { cli: "grok", sessionId: "s-other", task: "T500" });
  n.store.db.prepare(`INSERT INTO sessions (agent,cli,session_id,pid,channel,updated_at,pid_start,task) VALUES ('stale','grok','s-stale',1,0,?, 'dead','T497')`)
    .run(new Date().toISOString());
  assert.equal(n.store.schemaVersion(), SCHEMA_VERSION);
  assert.equal(n.recipientAddrs(["task:T497"]), null);
  assert.doesNotThrow(() => assertKnownRecipients(n, ["task:T497", "task:nope"]));
  assert.ok(capsNeeded({ kind: "message", to: ["task:T497"] } as Envelope).includes("broadcast"));
  assert.ok(!capsNeeded({ kind: "message", to: ["on-task"] } as Envelope).includes("broadcast"));

  const sent = n.send({ from: "boss", to: ["task:T497"], subject: "s", body: "b" });
  assert.deepEqual(new Set(sent.local), new Set(["on-task", "also"]));
  assert.equal(sent.remote.length, 0);
  assert.equal(n.inbox("other").length, 0);
  assert.equal(n.inbox("stale").length, 0);
  const receipts = recipientReceipts(n, sent.envelope.id, sent.targets);
  assert.deepEqual(receipts.map((r) => r.address).sort(), ["also@alpha", "on-task@alpha"]);
  assert.ok(receipts.every((r) => r.to === "task:T497"));

  const bad = n.send({ from: "boss", to: ["task:nope"], subject: "s", body: "b" });
  assert.deepEqual(bad.local, []);
  assert.match(bad.warnings.join("\n"), /task:nope: not a CLEO task id/);
  assert.equal(n.inbox("on-task").length, 1);

  n.bindSession({ agent: "on-task", cli: "grok", session_id: "s-on", pid: process.pid });
  const kept = n.store.db.prepare("SELECT task, lane FROM sessions WHERE cli='grok' AND session_id='s-on'").get() as { task: string; lane: string };
  assert.equal(kept.task, "T497");
  assert.equal(kept.lane, "implementation");
});

test("T1084: task addressing uses the explicit project or the sender's one binding across checkouts", (t) => {
  const { n, bind, project, elm } = world(t);
  bind("east", "one");
  bind("west", "two", project("other-checkout", "oak-001"));
  bind("foreign", "three", elm);
  for (const sessionId of ["one", "two", "three"]) setSessionPresence(n, { cli: "grok", sessionId, task: "T33" });
  const draft = { from: "boss", to: ["task:T33"], subject: "s", body: "T33 progress" };
  const sent = n.send(draft);
  assert.deepEqual(sent.local.sort(), ["east", "west"]);
  assert.equal(sent.envelope.meta.project_key, "oak-001");
  assert.equal(n.inbox("foreign").length, 0);
  assert.deepEqual(n.send({ ...draft, project: elm }).local, ["foreign"]);
  assert.equal(n.searchTasks(["T33"], "foreign", elm).results[0].message?.id, n.inbox("foreign")[0].id);
  const byId = n.send({ ...draft, project: "elm-002" });
  assert.deepEqual(byId.local, ["foreign"]);
  assert.equal(byId.envelope.meta.project_key, "elm-002");
});

test("T1084: a shared git origin alone does not merge two local folders", (t) => {
  const { n, bind } = world(t);
  for (const name of ["left", "right"]) {
    const folder = join(n.home, name);
    mkdirSync(join(folder, ".git"), { recursive: true });
    writeFileSync(join(folder, ".git", "config"), '[remote "origin"]\nurl = https://github.com/example/shared.git\n');
    bind(name, name, folder);
    setSessionPresence(n, { cli: "grok", sessionId: name, task: "T33" });
  }
  const sent = n.send({ from: "left", to: ["task:T33"], subject: "s", body: "T33" });
  assert.deepEqual(sent.local, ["left"]);
  assert.equal(sent.envelope.meta.project_key, "github.com/example/shared");
  assert.equal(n.inbox("right").length, 0);
});

test("T1084: missing or ambiguous bindings refuse the whole send before delivery", (t) => {
  const { n, bind, oak, elm } = world(t);
  const draft = { from: "boss", to: ["direct", "task:T33"], subject: "s", body: "T33" };
  n.bindSession({ agent: "unbound", cli: "grok", session_id: "s", pid: process.pid, cwd: oak });
  setSessionPresence(n, { cli: "grok", sessionId: "s", task: "T33" });
  assert.throws(() => n.send({ ...draft, project: oak, project_key: "elm-002" }), { code: "TASK_PROJECT_MISMATCH" });
  assert.throws(() => n.send({ ...draft, from: "unknown" }), { code: "TASK_PROJECT_REQUIRED", message: /--project/ });
  assert.throws(() => n.send(draft), { code: "TASK_PROJECT_NO_MATCH" });
  bind("worker", "w", elm);
  setSessionPresence(n, { cli: "grok", sessionId: "w", task: "T33" });
  assert.throws(() => n.send(draft), { code: "TASK_PROJECT_NO_MATCH", message: /elm-002.*name@host/ });
  noteProject(n.store, "boss", elm, true);
  assert.throws(() => n.send(draft), { code: "TASK_PROJECT_AMBIGUOUS", message: /elm-002.*oak-001/ });
  noteProject(n.store, "worker", oak, true);
  assert.throws(() => n.send({ ...draft, project: oak }), { code: "TASK_PROJECT_AMBIGUOUS", message: /elm-002.*oak-001/ });
  assert.equal(n.inbox("direct").length, 0);
  assert.equal(n.inbox("worker").length, 0);
  assert.equal(n.inbox("unbound").length, 0);
  assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM messages").get()?.n, 0);
});

test("task: queues one scoped copy to a paired host and does not fan out again on receive", async (t) => {
  const { n, bind } = world(t);
  bind("on-task", "s-on");
  setSessionPresence(n, { cli: "grok", sessionId: "s-on", task: "T497" });
  const beta = world(t, "beta");
  for (const [a, b] of [[n, beta.n], [beta.n, n]]) {
    a.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:9" }, "fixture");
  }
  beta.bind("remote-oak", "oak");
  beta.bind("remote-elm", "elm", beta.elm);
  for (const sessionId of ["oak", "elm"]) setSessionPresence(beta.n, { cli: "grok", sessionId, task: "T497" });
  const refresh = async (seq: number, task_scope?: number) => {
    const agents = [{ name: "remote-oak", state: "live", harness: "grok", project_keys: ["github.com/example/oak-001"], ...(task_scope && { task_scope }) }];
    const sign = (data: object) => signData(beta.n.key.privateKey, canonical(data));
    const body = { v: 1, host: "beta", agents };
    await refreshDirectory(n, (async () => Response.json({ ...body, sig: sign(body), seq, seq_sig: sign({ ...body, v: 2, seq }) })) as typeof fetch);
  };
  await refresh(1); // 0.5.114 advertises the same project key but fans out to unrelated projects.
  const draft = { from: "boss", to: ["task:T497"], subject: "s", body: "b" };
  assert.throws(() => n.send({ ...draft, to: [...draft.to, "remote-oak@beta"] }), { code: "TASK_PROJECT_UNSUPPORTED" });
  assert.deepEqual(n.send(draft).remote, []);
  await refresh(2, 1);
  const sent = n.send({ from: "boss", to: ["task:T497", "on-task"], subject: "s", body: "b" });
  assert.deepEqual(sent.remote, ["beta"]);
  assert.deepEqual(sent.envelope.meta.local_names, ["on-task"]);
  const receipts = recipientReceipts(n, sent.envelope.id, sent.targets);
  assert.ok(receipts.some((r) => r.address === "on-task@alpha" && r.to === "task:T497"));
  assert.ok(receipts.some((r) => r.address === "*@beta" && r.state === "remote"));
  assert.equal(beta.n.receive(sent.envelope, "alpha"), "accepted");
  assert.equal(beta.n.receive(sent.envelope, "alpha"), "duplicate");
  assert.equal(beta.n.inbox("remote-oak").length, 1);
  assert.equal(beta.n.inbox("remote-elm").length, 0);
  assert.equal(beta.n.store.db.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 0);
  for (const project_key of [undefined, "unknown-003"]) {
    const raw = buildEnvelope({ from: "boss@alpha", to: ["task:T497"], subject: "s", body: "b", project: beta.oak, project_key });
    const signed = signEnvelope(raw, n.host, n.key.publicKey, n.key.privateKey);
    assert.match(beta.n.receive(signed, "alpha"), /^rejected:TASK_PROJECT_/);
  }
  assert.equal(beta.n.inbox("remote-oak").length, 1);
});
