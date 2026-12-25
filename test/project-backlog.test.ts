import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { parseRpcLine, startRpcHost } from "../src/daemon-rpc.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { canonical, signData } from "../src/crypto.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { projectBacklog } from "../src/project-backlog.ts";
import { mailboxLiveness } from "../src/receipts.ts";
import { strandedMail } from "../src/doctor.ts";
import { surfacedKey } from "../src/stranded.ts";
import { noteProject } from "../src/registry.ts";
import { LIVE_DELIVERY_SQL } from "../src/store.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-backlog-")));
  const project = (name: string, key: string) => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".cleo"), { recursive: true });
    writeFileSync(join(dir, ".cleo/project-id"), key + "\n");
    return dir;
  };
  const a = project("alpha-app", "alpha-id"), b = project("beta-app", "beta-id");
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  t.after(() => { n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const agent of ["reader", "sender", "shared", "cli-user", "mcp-user"]) n.registerAgent(agent);
  noteProject(n.store, "reader", a, true);
  noteProject(n.store, "shared", a, true);
  noteProject(n.store, "shared", b, true);
  const env = { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: process.env.AGENTMBX_DEV ?? "1" };
  const send = (to: string[], project?: string) => n.send({ from: "sender", to, project, kind: "message", subject: "private-test-subject", body: "secret" }).envelope.id;
  return { a, b, n, env, send };
}

test("T982: count originals by scope, urgency and recipient, excluding settled and copied mail", t => {
  const { a, b, n, send } = fixture(t);
  const backlog = () => projectBacklog(n, "reader", a);
  send(["reader"], a);
  assert.equal(n.store.archive("reader", "2099-01-01T00:00:00.000Z").count, 1);
  n.ack(send(["reader"], a), "reader");
  const ask = (reply_by?: string) => n.send({ from: "sender", to: ["reader"], subject: "question", body: "x",
    kind: "request", needs_reply: true, project: a, metadata: reply_by ? { reply_by } : undefined }).envelope;
  ask("2000-01-01T00:00:00.000Z");
  const answered = ask();
  n.send({ from: "reader", to: ["sender"], kind: "reply", body: "done", subject: "answer", reply_to: answered.id, thread: answered.thread });
  assert.equal(backlog().deliveries, 0);
  const original = send(["reader"], a);
  n.store.addDelivery(original, "shared", "delivered", { source: "forwarded" });
  n.store.addDelivery(original, "sender", "delivered", { source: "owner-transferred" });
  send(["shared"]);
  send(["reader"], b);
  send(["reader", "shared"], a);
  n.send({ from: "sender", to: ["reader"], kind: "alert", project: b, project_key: "alpha-id", subject: "same project on another host", body: "x" });
  const question = ask();
  n.setDelivery(question.id, "reader", "read");
  assert.deepEqual(backlog(), { project: a, deliveries: 5, messages: 4, urgent: 2, unknownScope: 1, digestCovered: null });
  assert.deepEqual(projectBacklog(n, "reader", b), { project: b, deliveries: 1, messages: 1, urgent: 0, unknownScope: 1, digestCovered: null });
});

test("T982: a recorded alias belongs to the same project, but a conflicting key wins", t => {
  const { a, n, send } = fixture(t);
  const alias = join(a, "..", "linked-worktree");
  symlinkSync(a, alias, "junction");
  noteProject(n.store, "reader", alias, true);
  send(["reader"], alias);
  send(["reader"]);
  n.send({ from: "sender", to: ["reader"], project: alias, project_key: "beta-id",
    kind: "alert", subject: "different project", body: "x" });
  assert.deepEqual(projectBacklog(n, "reader", a),
    { project: a, deliveries: 2, messages: 2, urgent: 0, unknownScope: 0, digestCovered: null });
});

test("T982: only a held lead sees pending digest coverage, never the office messages themselves", t => {
  const { a, n, send } = fixture(t);
  const holder = bindWakeLease(n, { agent: "cli-user", cli: "claude", session_id: "digest", pid: process.pid, cwd: a });
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  const record = makeLead({ project: a, agent: "cli-user", host: n.host, ownerPub: owner.publicKey });
  storeLead(n, record, signData(owner.privateKey, canonical(record)));
  const newest = send(["reader"], a);
  const digest = send(["alpha-app"], a);
  n.store.set(surfacedKey("reader"), JSON.stringify({ newest, digest, at: Date.now() }));
  const leases = new IdentityLeases(n.store);
  const head = () => leases.withHeldRead("cli-user", holder.token, () => projectBacklog(n, "cli-user", a));
  assert.equal(projectBacklog(n, "cli-user", a).digestCovered, null);
  assert.equal(projectBacklog(n, "reader", a).digestCovered, null);
  assert.deepEqual(head(), { project: a, deliveries: 1, messages: 1, urgent: 0, unknownScope: 0, digestCovered: 1,
    lead: { officeUnread: 1, forwardedUnread: 0, stranded: 1, strandedUrgent: 0, unknownHolder: 0 } });
  send(["reader"], a);
  assert.equal(head().digestCovered, 1);
  const slot = n.store.db.prepare("SELECT slot FROM project_mailboxes WHERE key=?").get("alpha-id")!.slot as string;
  n.store.setDelivery(digest, slot, "acked");
  assert.equal(head().digestCovered, 0);
  n.store.set(surfacedKey("reader"), "bad saved digest");
  assert.equal(head().digestCovered, 0);
  send(["reader", "alpha-app"], a);
  assert.equal(projectBacklog(n, "shared", a).deliveries, 2, "office recipients are private even when also addressed to a member");
});

test("T987: office unread, offline deliveries, ambiguous scope and uncertain holders stay separate", t => {
  const { a, b, n, send } = fixture(t);
  const holder = bindWakeLease(n, { agent: "cli-user", cli: "claude", session_id: "office", pid: process.pid, cwd: a });
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  const record = makeLead({ project: a, agent: "cli-user", host: n.host, ownerPub: owner.publicKey });
  storeLead(n, record, signData(owner.privateKey, canonical(record)));
  const leases = new IdentityLeases(n.store);
  const count = () => leases.withHeldRead("cli-user", holder.token, () => projectBacklog(n, "cli-user", a));
  const slot = n.store.db.prepare("SELECT slot FROM project_mailboxes WHERE key=?").get("alpha-id")!.slot as string;
  n.store.setDelivery(send(["alpha-app"], a), slot, "read");
  send(["alpha-app"], a);
  n.store.addDelivery(send(["reader"], a), slot, "delivered", { source: "forwarded" });
  n.setDelivery(n.send({ from: "sender", to: ["reader"], project: a, kind: "alert", subject: "urgent", body: "x" }).envelope.id, "reader", "read");
  send(["reader"], b);
  send(["shared"]);
  send(["shared"], a);
  n.store.set("identity-conflict:shared", "test");
  n.ack(send(["reader"], a), "reader");
  send(["cli-user"], a);
  assert.equal(projectBacklog(n, "cli-user", a).lead, undefined, "identity without a held scope");
  const answer = count();
  assert.equal(answer.unknownScope, 1);
  assert.equal(answer.deliveries, 4);
  assert.deepEqual(answer.lead, { officeUnread: 1, forwardedUnread: 1, stranded: 2, strandedUrgent: 1, unknownHolder: 1 });
  bindWakeLease(n, { agent: "reader", cli: "codex", session_id: "new-reader", pid: process.pid, cwd: a });
  assert.deepEqual(count().lead, { officeUnread: 1, forwardedUnread: 1, stranded: 0, strandedUrgent: 0, unknownHolder: 1 });
  const beat = n.store.db.prepare("UPDATE identity_leases SET heartbeat_at=? WHERE name='reader'");
  beat.run(Date.now() - 240_000);
  assert.equal(mailboxLiveness(n, "reader").state, "offline", "three missed polls but still a live process");
  const checks = strandedMail(n);
  assert.equal(checks.find(c => c.subject === "reader")?.id, "stranded-mail");
  assert.equal(checks.find(c => c.subject === "shared")?.id, "mail-holder-unknown");
  assert.equal(count().lead!.stranded, 2);
  beat.run(Date.now() + 60_000);
  assert.equal(strandedMail(n).find(c => c.subject === "reader")?.id, "mail-holder-unknown");
  assert.equal(count().lead!.unknownHolder, 3, "clock reversal must not imply delivery");
  beat.run(Date.now());
  assert.equal(count().lead!.stranded, 0);
  const group = send(["reader"], a);
  n.store.tx(() => {
    for (let i = 0; i < 260; i++) n.store.addDelivery(group, "offline-" + i, "delivered");
  });
  const large = count();
  assert.equal(large.deliveries, 265);
  assert.equal(large.lead!.stranded + large.lead!.unknownHolder, 264);
  assert.ok(large.lead!.unknownHolder >= 9, "unexamined holders are explicitly unknown");
  n.store.db.prepare("UPDATE project_mailboxes SET home_host='remote' WHERE slot=?").run(slot);
  assert.equal(count().lead, undefined, "a local lead cannot read a remote office");
  assert.equal(count().digestCovered, null);
});

test("T982: CLI and MCP return the same read-only counts and refuse other projects", async t => {
  const { a, b, n, env, send } = fixture(t);
  const msg = send(["reader", "shared"], a);
  send(["shared"], b);
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, "inbox", "--as", "cli-user", "--cli", "claude", "--session", "backlog-session", "--backlog", "--json", ...args], { cwd: a, env, encoding: "utf8" });
  bindWakeLease(n, { agent: "cli-user", cli: "claude", session_id: "backlog-session", pid: process.pid, cwd: a });
  const client = new Client({ name: "backlog", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: a, env: { ...env, MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    await client.callTool({ name: "mbx_whoami", arguments: {} });
    const state = () => ["SELECT msg_id,agent,state,updated_at FROM deliveries", "SELECT name,token,released_at FROM identity_leases", "SELECT * FROM policies", "SELECT * FROM session_exposures"].map(sql => n.store.db.prepare(sql).all());
    const before = state();
    const res = cli();
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const call = (project: string) => client.callTool({ name: "mbx_project", arguments: { view: "backlog", project } });
    const ok = await call(a);
    assert.equal(ok.isError, undefined);
    assert.deepEqual(ok.structuredContent, JSON.parse(res.stdout));
    assert.equal(ok.structuredContent!.deliveries, 2);
    assert.equal(ok.structuredContent!.messages, 1);
    assert.equal(ok.structuredContent!.digestCovered, null);
    assert.equal(ok.structuredContent!.lead, undefined);
    assert(!JSON.stringify(ok).includes(msg));
    assert.doesNotMatch(JSON.stringify(ok), /private-test-subject|secret|sender@alpha/);
    assert.equal((await call(b)).isError, true);
    for (const page of [{ limit: 1 }, { cursor: "old-cursor" }]) {
      assert.equal((await client.callTool({ name: "mbx_project", arguments: { view: "backlog", ...page } })).isError, true);
    }
    assert.notEqual(cli("--project", b).status, 0);
    assert.notEqual(cli("--limit", "1").status, 0);
    assert.notEqual(cli("--office").status, 0);
    assert.deepEqual(state(), before);
    const owner = unlockOwnerKey(n.home, "test-only-passphrase");
    const appoint = (agent: string) => {
      const record = makeLead({ project: a, agent, host: n.host, ownerPub: owner.publicKey });
      storeLead(n, record, signData(owner.privateKey, canonical(record)));
    };
    appoint("cli-user");
    send(["alpha-app"], a);
    const prior = state();
    const lead = JSON.parse(cli().stdout);
    assert.deepEqual(lead.lead, { officeUnread: 1, forwardedUnread: 0, stranded: 2, strandedUrgent: 0, unknownHolder: 0 });
    assert.deepEqual((await call(a)).structuredContent, ok.structuredContent);
    assert.deepEqual(state(), prior);
    appoint("mcp-user");
    const after = state();
    assert.equal(JSON.parse(cli().stdout).lead, undefined, "former lead still holds its own lease");
    const replacement = await call(a);
    assert.deepEqual(replacement.structuredContent, lead);
    assert.doesNotMatch(JSON.stringify(replacement), /private-test-subject|reader|shared|sender@alpha/);
    assert.deepEqual(state(), after);
  } finally { await client.close(); }
});

test("T994: backlog is private to MCP and the worker rejects a stale lease", async t => {
  const { a, n, send } = fixture(t);
  const held = bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "holder", pid: process.pid, cwd: a });
  const args = { agent: "reader", token: held.token, project: a };
  const line = Buffer.from(JSON.stringify({ v: 1, id: 1, verb: "mcp.backlog", args })).toString("base64");
  assert.throws(() => parseRpcLine("MBXRPC1 " + line), /unknown method/);
  const host = startRpcHost(n, async () => null);
  t.after(() => host.stop());
  send(["reader"], a);
  assert.deepEqual(await host.backlog("reader", held.token, a), projectBacklog(n, "reader", a));
  held.release();
  await assert.rejects(host.backlog("reader", held.token, a), { code: "IDENTITY_LEASE_LOST" });
});

test("T994: a cold backlog process probe leaves the MCP transport responsive", async t => {
  const { a, n, env, send } = fixture(t);
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "stopped", pid: process.pid, cwd: a });
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  const record = makeLead({ project: a, agent: "mcp-user", host: n.host, ownerPub: owner.publicKey });
  storeLead(n, record, signData(owner.privateKey, canonical(record)));
  send(["reader"], a);
  // A missing holder with no resumable binding. Only that lookup is slow.
  n.store.db.prepare("UPDATE identity_leases SET holder_pid=2147483647 WHERE name='reader'").run();
  n.store.db.prepare("DELETE FROM sessions WHERE agent='reader'").run();
  const marker = join(n.home, "probing"), hook = join(n.home, "probe.mjs");
  // The stdio process and its worker both inherit --import. Exercise the same cold BSD path on Linux.
  writeFileSync(hook, `
    import { procReadSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { writeFileSync } from "node:fs";
    import { threadId } from "node:worker_threads";
    procSeams.platform = "darwin";
    const read = procReadSeams.readSync;
    procReadSeams.readSync = (pids, ms) => {
      if (!pids.includes(2147483647)) return read(pids, ms);
      writeFileSync(${JSON.stringify(marker)}, String(threadId));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      return new Map([[2147483647, "gone"]]);
    };
  `);
  const client = new Client({ name: "backlog-ping", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: a, env: { ...env, AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    await client.callTool({ name: "mbx_whoami", arguments: {} });
    let finished = false;
    const answer = client.callTool({ name: "mbx_project", arguments: { view: "backlog" } }).finally(() => { finished = true; });
    const until = Date.now() + 8000;
    while (!finished && !existsSync(marker) && Date.now() < until) await delay(2);
    const start = performance.now();
    await client.ping();
    const elapsed = performance.now() - start, stillRunning = !finished;
    const result = await answer;
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.deepEqual(result.structuredContent, { project: a, deliveries: 1, messages: 1, urgent: 0, unknownScope: 0, digestCovered: 0,
      lead: { officeUnread: 0, forwardedUnread: 0, stranded: 1, strandedUrgent: 0, unknownHolder: 0 } });
    assert.ok(existsSync(marker), "cold probe did not run");
    const thread = Number(readFileSync(marker, "utf8"));
    t.diagnostic(`ping ${elapsed.toFixed(2)} ms during 350 ms process read on thread ${thread}`);
    assert.ok(stillRunning && elapsed < 20, "ping must finish during the probe in under 20 ms");
    assert.ok(thread > 0, "process lookup must run on the RPC worker");
  } finally { await client.close(); }
});

test("T1003: a slow RPC worker start does not spend the first backlog call's 3000 ms deadline", async t => {
  const { a, n, env, send } = fixture(t);
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "holder", pid: process.pid, cwd: a });
  send(["reader"], a);
  // In-test hook: only the RPC worker thread (its workerData names the home) takes 3500 ms to start, past the call deadline.
  const hook = join(n.home, "slow-start.mjs");
  writeFileSync(hook, `
    import { isMainThread, workerData } from "node:worker_threads";
    if (!isMainThread && typeof workerData?.home === "string") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
  `);
  const client = new Client({ name: "backlog-slow-start", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: a, env: { ...env, AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    const start = performance.now();
    const result = await client.callTool({ name: "mbx_project", arguments: { view: "backlog" } });
    t.diagnostic(`first backlog call ${(performance.now() - start).toFixed(0)} ms with a 3500 ms worker start`);
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.partialDeepStrictEqual(result.structuredContent, { project: a, deliveries: 1 });
  } finally { await client.close(); }
});

test("T985: foreign project deliveries never reach the per-delivery metadata checks", t => {
  const { a, b, n, send } = fixture(t);
  const local = send(["reader"], a);
  const foreign = n.send({ from: "sender", to: ["shared"], kind: "message", project: b,
    subject: "unrelated", body: "x" }).envelope;
  // Keep CI deterministic. Count actual SQL evaluations, independent of host speed.
  n.store.tx(() => {
    for (let i = 1; i < 20_000; i++) {
      const id = "01MAF" + String(i).padStart(21, "0");
      assert.ok(n.store.insertMessage({ ...foreign, id, thread: id }, "local", "local", null));
      n.store.addDelivery(id, "shared");
    }
  });
  const db = n.store.db, prepare = db.prepare.bind(db);
  const checked: string[] = [];
  db.function("record_probe", id => { checked.push(String(id)); return 1; });
  t.mock.method(db, "prepare", (sql: string) => prepare(sql.replace(LIVE_DELIVERY_SQL,
    `(record_probe(d.msg_id) AND ${LIVE_DELIVERY_SQL})`)));
  assert.deepEqual(projectBacklog(n, "reader", a),
    { project: a, deliveries: 1, messages: 1, urgent: 0, unknownScope: 0, digestCovered: null });
  assert.equal(checked.length, 1);
  assert.equal(checked[0], local);
});

test("T983: reopening repairs the pending index and the actual aggregate seeks by state", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-backlog-index-"));
  const old = new MbxNode(home, { host: "alpha" });
  const version = old.store.schemaVersion();
  old.close();
  const previous = new DatabaseSync(join(home, "mbx.db"));
  previous.exec("DROP INDEX deliveries_pending");
  previous.close();
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  assert.equal(n.store.schemaVersion(), version);
  const db = n.store.db, prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("WITH pending AS")) {
      const params = Object.fromEntries([...sql.matchAll(/\$\w+/g)].map(([key]) => [key, null]));
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all(params).map(r => String(r.detail)));
    }
    return prepare(sql);
  });
  const before = prepare("SELECT total_changes() n").get()!.n;
  assert.equal(projectBacklog(n, "reader", home).deliveries, 0);
  assert.equal(prepare("SELECT total_changes() n").get()!.n, before);
  assert.ok(plans.some(p => p.includes("SEARCH d USING COVERING INDEX deliveries_pending")));
  assert.deepEqual(plans.filter(p => p.startsWith("SCAN ") && p !== "SCAN work"), []);
  assert.ok(plans.every(p => !p.includes("audit")));
});
