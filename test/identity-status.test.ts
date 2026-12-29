import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { formatUnboundStart, listIdentityStatus } from "../src/identity-status.ts";
import { _resetProcCache, procSeams, procStart } from "../src/proc.ts";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { inspectLeaseProcess, type ProcessEvidence } from "../src/identity-leases.ts";
import { identityGeneration, publishIdentityControl } from "../src/identity-control.ts";
import { isRetired } from "../src/identity-cleanup.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { GLOBAL_SCOPE, effectiveMode, makeLeadMode, storeLeadMode } from "../src/lead-seat.ts";
import { newPresenceTimer, postPresence, presenceTick, presenceView, writeNexusLink, type PresenceAgent } from "../src/nexus-presence.ts";
import { allocateProjectMailbox, slotFor } from "../src/project-mailbox.ts";
import { resolveProject } from "../src/project-key.ts";
import { noteProject } from "../src/registry.ts";
import { buildRoster } from "../src/roster.ts";
import { settleEphemeral } from "../src/persona-gc.ts";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = (home: string, ...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args], {
  encoding: "utf8", env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1" }, timeout: 20_000,
});

test("identity inventory distinguishes current, expired, unknown and legacy ownership without mutating leases", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-identities-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const names = ["held", "released", "idle", "dead", "reused", "unknown", "conflicted"];
  const leases = new IdentityLeases(node.store, { clock: () => 1000, idleTtlMs: 100, inspect: pid => ({ alive: true, start: `birth-${pid}` }) });
  names.forEach((name, i) => {
    const lease = leases.claim(name, { pid: 100 + i, start: `birth-${100 + i}`, cli: ["claude", "codex", "kimi", "opencode"][i % 4], sessionId: name, keyFp: "aaaa-bbbb-cccc-dddd" });
    if (name === "released") leases.release(name, lease.token);
  });
  node.store.db.prepare("UPDATE identity_leases SET heartbeat_at=900 WHERE name='idle'").run();
  node.store.set("identity-conflict:conflicted", "retained");
  node.registerAgent("legacy", { cli: "kimi" });
  node.store.db.prepare("INSERT INTO agents (name,host) VALUES ('remote-only','beta')").run();
  for (let i = 0; i < 2; i++) {
    const id = node.send({ from: "sender", to: ["held"], subject: "history", body: "preserved" }).envelope.id;
    if (i === 1) node.ack(id, "held");
  }
  const before = node.store.db.prepare("SELECT * FROM identity_leases ORDER BY name").all();
  const audit = node.store.db.prepare("SELECT * FROM audit").all();
  const result = listIdentityStatus(home, { now: 1050, inspect: pid => {
    if (pid === 103) return { alive: false, start: null };
    if (pid === 104) return { alive: true, start: "replacement" };
    if (pid === 105) throw new Error("unavailable");
    return { alive: true, start: `birth-${pid}` };
  } });
  assert.equal(result.advisory, true);
  assert.deepEqual(Object.fromEntries(result.identities.map(r => [r.name, r.state])), {
    conflicted: "conflict", dead: "available", held: "held", idle: "available", legacy: "legacy", released: "available", reused: "available", unknown: "unknown",
  });
  const held = result.identities.find(r => r.name === "held")!;
  assert.equal(held.unread, 1); assert.equal(held.messages, 2); assert.ok(held.last_activity);
  for (const lease of before) assert.ok(!JSON.stringify(result).includes(lease.token as string));
  assert.deepEqual(node.store.db.prepare("SELECT * FROM identity_leases ORDER BY name").all(), before);
  assert.deepEqual(node.store.db.prepare("SELECT * FROM audit").all(), audit);
});

test("identity CLI inspects schema v1 without migration or registration", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-identity-v1-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  node.send({ from: "sender", to: ["historical"], subject: "unread", body: "kept" });
  node.store.db.exec("DROP TABLE identity_leases; PRAGMA user_version=1"); node.close();
  const path = join(home, "mbx.db"), before = readFileSync(path);
  // T1162: nobody holds it and nothing makes it persistent, so the list counts it, with its unread mail; --all lists it.
  const counted = JSON.parse(cli(home, "identity", "list", "--json").stdout);
  assert.deepEqual([counted.identities, counted.hidden, counted.hidden_with_unread], [[], 1, 1]);
  const response = cli(home, "identity", "list", "--all", "--json");
  assert.equal(response.status, 0, response.stderr);
  const result = JSON.parse(response.stdout);
  assert.equal(result.schema_version, 1); assert.equal(result.identities[0].name, "historical");
  assert.equal(result.identities[0].state, "legacy"); assert.equal(result.identities[0].unread, 1);
  assert.deepEqual(readFileSync(path), before);
  const check = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='identity_leases'").get(), undefined); }
  finally { check.close(); }
  assert.match(cli(home, "identity", "list", "--all").stdout, /historical\tunregistered\tlegacy \(claimable\)\t1 unread/);
  assert.doesNotMatch(cli(home, "identity", "list", "--all").stdout, /more/, "nothing is left out: no count line");
  assert.match(cli(home, "identity", "list").stdout, /\nNo local identities\.\n\+ 1 more, 1 with unread mail \(--all shows them\)\n$/);
});

test("identity CLI help and usage do not create a mailbox", t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-identity-missing-")), home = join(root, "missing");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  assert.match(cli(home, "identity", "--help").stdout, /identity list/);
  assert.equal(cli(home, "identity", "claim").status, 2);
  assert.equal(cli(home, "identity", "list").status, 3);
  assert.equal(existsSync(home), false);
});

test("identity inventory refuses future schemas without modifying them", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-identity-future-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  node.store.db.exec("PRAGMA user_version=999"); node.close();
  const before = readFileSync(join(home, "mbx.db"));
  assert.throws(() => listIdentityStatus(home), { code: "STALE_SERVER" });
  assert.deepEqual(readFileSync(join(home, "mbx.db")), before);
});

test("T709: listing the caller's own lease reads no process table, even on macOS", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t709-")), node = new MbxNode(home, { host: "alpha" });
  const saved = { platform: procSeams.platform, ps: procSeams.ps };
  let spawns = 0;
  // Fake darwin on every CI platform: the table read becomes a counted ps call instead of /proc.
  procSeams.platform = "darwin";
  procSeams.ps = () => { spawns += 1; return ""; };
  _resetProcCache();
  t.after(() => { procSeams.platform = saved.platform; procSeams.ps = saved.ps; _resetProcCache(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const now = Date.now();
  const leases = new IdentityLeases(node.store, { clock: () => now, inspect: pid => ({ alive: true, start: `birth-${pid}` }) });
  leases.claim("worker", { pid: 4242, start: "birth-4242", cli: "claude", sessionId: "s-own", keyFp: "aaaa-bbbb-cccc-dddd" });
  const inspect = (pid: number) => ({ alive: true, start: `birth-${pid}` });

  const own = listIdentityStatus(home, { now, inspect, caller: { cli: "claude", sessionId: "s-own", pid: 4242, providerPid: 4000 } });
  assert.equal(own.identities.find(i => i.name === "worker")?.state, "held");
  assert.equal(spawns, 0, "the caller's own lease is answered without ps");

  // Control: another server of the same session still needs the provider view, so the seam is really exercised.
  listIdentityStatus(home, { now, inspect, caller: { cli: "claude", sessionId: "s-own", pid: 5151, providerPid: 5000 } });
  assert.equal(spawns, 1, "a sibling server of the same session reads the table once");
});

// ---- T1162: every mailbox is persistent or ephemeral ---------------------------------------------------------------
// One project (orbit) homed on this host, its lead "boss" (role lead, live), a signed balanced mode. Fake clock and
// injected process evidence, as in project-inbox.test.ts.
function lifetimeWorld(t: TestContext, real = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lifetime-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  t.after(() => { n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const owner = generateKeyPair();
  n.addApprovedPeer({ host: "ownerhost", pubkey: generateKeyPair().publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const A = join(root, "orbit");
  mkdirSync(join(A, ".cleo"), { recursive: true });
  writeFileSync(join(A, ".cleo", "project-id"), "6b2f6a52-9c1e-4d7e-b0a4-5f2a17c3e9d1\n");
  const project = realpathSync(A), office = slotFor(resolveProject(project).key);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const now = Math.floor(Date.now() / 1000) * 1000;
  const procs = new Map<number, ProcessEvidence>();
  const inspect = (pid: number): ProcessEvidence => procs.get(pid) ?? { alive: null, start: null };
  const leases = () => new IdentityLeases(n.store, { clock: () => now, inspect });
  let nextPid = 950_000;
  /** A project member that a live session holds. Returns its lease. `real`: this test process is the session, so a CLI it
   *  starts acts inside that lease (--cli claude --session s-<agent>). */
  const live = (agent: string, role?: string, real = false) => {
    const pid = real ? process.pid : nextPid++, start = real ? inspectLeaseProcess(pid).start! : "birth-" + pid, keyFp = fingerprint(generateKeyPair().publicKey);
    procs.set(pid, { alive: true, start });
    n.registerAgent(agent, role ? { role } : {}); noteProject(n.store, agent, project, true);
    const lease = leases().claim(agent, { pid, start, keyFp, cli: "claude", sessionId: `s-${agent}` });
    if (real) publishIdentityControl(n.store, { v: 1, cli: "claude", session_id: `s-${agent}`, lease_session_id: `s-${agent}`, control_key: keyFp,
      mcp_pid: pid, mcp_start: start, parent_pid: pid, parent_start: start, agent, generation: identityGeneration(lease.token) });
    return lease;
  };
  live("boss", "lead", real);
  const lead = makeLead({ project, agent: "boss", host: n.host, ownerPub: owner.publicKey, now: new Date(now) });
  storeLead(n, lead, sign(lead));
  allocateProjectMailbox(n, project);
  const mode = makeLeadMode({ mode: "balanced", scope: GLOBAL_SCOPE, gen: effectiveMode(n, GLOBAL_SCOPE).gen + 1, ownerPub: owner.publicKey, now: new Date(now) });
  storeLeadMode(n, mode, sign(mode));
  const list = (o: { includeRetired?: boolean; project?: string; current?: boolean } = {}) => listIdentityStatus(n.home, { now, inspect, ...o });
  const named = (name: string, o: { includeRetired?: boolean } = {}) => list(o).identities.find((i) => i.name === name);
  const deliveries = (id: string) => (n.store.db.prepare("SELECT agent,state FROM deliveries WHERE msg_id=? ORDER BY agent").all(id) as { agent: string; state: string }[]).map((r) => `${r.agent}:${r.state}`);
  return { n, project, office, now, procs, inspect, leases, live, list, named, deliveries };
}
const denied = (e: unknown) => (e as { code?: string }).code === "MAILBOX_KIND_DENIED";
const usage = (e: unknown) => (e as { code?: string }).code === "USAGE_ERROR";

test("T1162 AC1: the lead or the owner sets persistent or ephemeral with a task; a worker cannot make itself persistent", (t) => {
  const w = lifetimeWorld(t);
  // Not set until someone sets it; the role lead reads as persistent.
  w.live("dev", "developer");
  assert.deepEqual(w.n.mailboxKind("dev"), { lifetime: null, role: "developer", task: null });
  assert.deepEqual(w.n.mailboxKind("boss"), { lifetime: "persistent", role: "lead", task: null });
  // The lead prepares the mailbox of a worker it starts: a task alone makes it ephemeral.
  assert.deepEqual(w.n.setMailboxKind("t77-worker", { role: "worker", task: "T77" }, { agent: "boss" }), { lifetime: "ephemeral", role: "worker", task: "T77" });
  // A worker may prepare the mailbox of a worker it starts, as ephemeral only.
  assert.deepEqual(w.n.setMailboxKind("t78-helper", { task: "T78" }, { agent: "dev" }), { lifetime: "ephemeral", role: null, task: "T78" });
  assert.throws(() => w.n.setMailboxKind("t79-helper", { lifetime: "persistent" }, { agent: "dev" }), denied);
  // It cannot make itself persistent, set its own kind at all, or change a recorded one.
  assert.throws(() => w.n.setMailboxKind("dev", { lifetime: "persistent" }, { agent: "dev" }), denied);
  assert.throws(() => w.n.setMailboxKind("dev", { lifetime: "ephemeral" }, { agent: "dev" }), denied);
  assert.throws(() => w.n.setMailboxKind("t78-helper", { lifetime: "persistent" }, { agent: "dev" }), denied);
  w.live("t77-worker");
  assert.throws(() => w.n.setMailboxKind("t77-worker", { lifetime: "persistent" }, { agent: "t77-worker" }), denied);
  assert.equal(w.n.mailboxKind("t77-worker").lifetime, "ephemeral");
  assert.equal(w.n.mailboxKind("dev").lifetime, null, "a refused request records nothing");
  // The lead sets a member of its project; the owner changes anything; an omitted field keeps its value.
  assert.deepEqual(w.n.setMailboxKind("dev", { lifetime: "persistent" }, { agent: "boss" }), { lifetime: "persistent", role: "developer", task: null });
  assert.deepEqual(w.n.setMailboxKind("dev", { lifetime: "ephemeral", task: "T5" }, { owner: true }), { lifetime: "ephemeral", role: "developer", task: "T5" });
  assert.deepEqual(w.n.setMailboxKind("dev", { role: "reviewer", task: null }, { owner: true }), { lifetime: "ephemeral", role: "reviewer", task: null });
  // The agreed limits.
  assert.throws(() => w.n.setMailboxKind("dev", { task: "77" }, { owner: true }), usage);
  assert.throws(() => w.n.setMailboxKind("dev", { task: "T12345678" }, { owner: true }), usage);
  assert.throws(() => w.n.setMailboxKind("dev", { role: "r".repeat(65) }, { owner: true }), usage);
  assert.throws(() => w.n.setMailboxKind("dev", { lifetime: "forever" as "persistent" }, { owner: true }), usage);
  assert.throws(() => w.n.setMailboxKind(w.office, { lifetime: "persistent" }, { owner: true }), usage);
});

test("T1162 AC2: a released ephemeral mailbox leaves the roster and the list at once; its unread mail goes to the lead; nothing is deleted", (t) => {
  const w = lifetimeWorld(t);
  w.n.setMailboxKind("t77-worker", { role: "worker", task: "T77" }, { agent: "boss" });
  const lease = w.live("t77-worker");
  const unread = w.n.send({ from: "outsider", to: ["t77-worker"], subject: "left over", body: "left over" }).envelope.id;
  const done = w.n.send({ from: "outsider", to: ["t77-worker"], subject: "done", body: "done" }).envelope.id;
  w.n.ack(done, "t77-worker");
  const roster = () => buildRoster(w.n, { project: w.project, now: w.now, inspect: w.inspect });
  assert.equal(w.named("t77-worker")?.state, "held");
  assert.ok(roster().agents.some((a) => a.name === "t77-worker"));

  assert.equal(w.leases().release("t77-worker", lease.token), true);
  // At once, before any sweep: out of the list (counted) and the roster, still found by name and task when asked for.
  assert.equal(w.named("t77-worker"), undefined);
  assert.equal(w.list().hidden, 1);
  assert.ok(!roster().agents.some((a) => a.name === "t77-worker"));
  assert.equal(roster().scope.hidden, 1);
  assert.deepEqual(w.deliveries(unread), ["t77-worker:delivered"], "the mail waits for the handover");

  const messages = w.n.store.db.prepare("SELECT COUNT(*) n FROM messages").get() as { n: number };
  const copies = w.n.store.db.prepare("SELECT COUNT(*) n FROM deliveries").get() as { n: number };
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), [{ name: "t77-worker", moved: 1 }]);
  // The unread copy is the project mailbox's now (the lead reads it), the same message from the same sender.
  assert.deepEqual(w.deliveries(unread), [`${w.office}:delivered`]);
  assert.equal(w.n.message(unread)?.from_addr, "outsider@alpha");
  assert.deepEqual(w.deliveries(done), ["t77-worker:acked"], "settled history stays in the mailbox");
  assert.deepEqual(w.n.store.db.prepare("SELECT COUNT(*) n FROM messages").get(), messages);
  assert.deepEqual(w.n.store.db.prepare("SELECT COUNT(*) n FROM deliveries").get(), copies);
  assert.equal(isRetired(w.n, "t77-worker"), true);
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), [], "handed over once");
  assert.equal(w.named("t77-worker"), undefined);
  assert.ok(!roster().agents.some((a) => a.name === "t77-worker"));
  // Findable by name and by task.
  const byTask = w.list({ includeRetired: true }).identities.filter((i) => i.task === "T77");
  assert.deepEqual(byTask.map((i) => [i.name, i.lifetime, i.role, i.retired, i.messages]), [["t77-worker", "ephemeral", "worker", true, 1]]);
  assert.equal(w.n.mailboxKind("t77-worker").task, "T77");
  // Presence stays partial: the ended worker is posted as away, with what Nexus needs to file it.
  const away = presenceView(w.n, w.now).agents.find((a) => a.name === "t77-worker");
  assert.deepEqual(away, { name: "t77-worker", harness: "claude-code", status: "away", ttl_seconds: 180, project_ids: ["6b2f6a52-9c1e-4d7e-b0a4-5f2a17c3e9d1"], lifetime: "ephemeral", role: "worker", task: "T77" });

  // A persistent mailbox that is released stays where it was.
  const dev = w.live("dev", "developer");
  w.n.setMailboxKind("dev", { lifetime: "persistent" }, { agent: "boss" });
  const kept = w.n.send({ from: "outsider", to: ["dev"], subject: "kept", body: "kept" }).envelope.id;
  w.leases().release("dev", dev.token);
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), []);
  assert.deepEqual(w.deliveries(kept), ["dev:delivered"]);
  assert.equal(w.named("dev")?.lifetime, "persistent");
  assert.ok(presenceView(w.n, w.now).agents.some((a) => a.name === "dev" && a.status === "away" && a.lifetime === "persistent"));
});

test("T1162 AC2: the handover leaves a held mailbox, a running session and a project without a mailbox alone, and is safe to run twice", (t) => {
  const w = lifetimeWorld(t);
  const db = w.n.store.db;
  const state = () => JSON.stringify([db.prepare("SELECT msg_id,agent,state FROM deliveries ORDER BY msg_id,agent").all(), db.prepare("SELECT name,released_at FROM identity_leases ORDER BY name").all(),
    db.prepare("SELECT name,project FROM identity_projects ORDER BY name,project").all(), db.prepare("SELECT name FROM agents ORDER BY name").all(),
    db.prepare("SELECT k,v FROM kv WHERE k GLOB 'retired:*' OR k GLOB 'alias:*' OR k GLOB 'cutover:*' OR k GLOB 'mailbox-kind:*' ORDER BY k").all(), db.prepare("SELECT COUNT(*) n FROM audit").get()]);
  const untouched = (why: string) => { const before = state(); assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), [], why); assert.equal(state(), before, why); };
  w.n.setMailboxKind("t81-worker", { task: "T81" }, { agent: "boss" });
  const lease = w.live("t81-worker");
  const unread = w.n.send({ from: "outsider", to: ["t81-worker"], subject: "left over", body: "left over" }).envelope.id;
  untouched("held");
  // Released, but the session that held it still runs (this test's own process stands in for it): its lease can come back.
  w.leases().release("t81-worker", lease.token);
  db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)").run("t81-worker", "claude", "s-t81-worker", process.pid, procStart(process.pid), new Date(w.now).toISOString());
  untouched("its session still runs");
  assert.equal(w.named("t81-worker"), undefined, "the list drops it at the release all the same");
  assert.deepEqual(w.deliveries(unread), ["t81-worker:delivered"]);
  // The session ends: handed over once, and a second run changes nothing.
  db.prepare("DELETE FROM sessions WHERE agent='t81-worker'").run();
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), [{ name: "t81-worker", moved: 1 }]);
  assert.deepEqual(w.deliveries(unread), [`${w.office}:delivered`]);
  untouched("already handed over");
  // A project that has no mailbox on this host: the mail stays where it is, and the mailbox is not retired.
  const other = join(dirname(w.project), "other");
  mkdirSync(join(other, ".cleo"), { recursive: true });
  writeFileSync(join(other, ".cleo", "project-id"), "0f3d7c11-2b4e-4a8f-9e61-7a2c5d9b8e40\n");
  w.n.setMailboxKind("t82-worker", { task: "T82" }, { owner: true });
  w.n.registerAgent("t82-worker"); noteProject(w.n.store, "t82-worker", realpathSync(other), true);
  w.procs.set(970_000, { alive: true, start: "birth-970000" });
  const stray = w.leases().claim("t82-worker", { pid: 970_000, start: "birth-970000", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-t82-worker" });
  const kept = w.n.send({ from: "outsider", to: ["t82-worker"], subject: "kept", body: "kept" }).envelope.id;
  w.leases().release("t82-worker", stray.token);
  untouched("no project mailbox");
  assert.deepEqual(w.deliveries(kept), ["t82-worker:delivered"]);
  assert.equal(isRetired(w.n, "t82-worker"), false);
});

test("T1162 AC2: an ephemeral mailbox whose holder is proven dead is handed over by the daemon's sweep", (t) => {
  const w = lifetimeWorld(t);
  w.n.setMailboxKind("t80-worker", { task: "T80" }, { agent: "boss" });
  w.n.registerAgent("t80-worker"); noteProject(w.n.store, "t80-worker", w.project, true);
  // A lease whose holder process does not exist (ESRCH), as in stale-lease-sweep.test.ts.
  w.n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
    VALUES ('t80-worker','tok',99999999,'ps-utc:Wed Jan  1 00:00:00 2020','aaaa-bbbb-cccc-dddd','codex','sess',?,?,1800000,NULL,NULL)`).run(Date.now(), Date.now());
  const unread = w.n.send({ from: "outsider", to: ["t80-worker"], subject: "left over", body: "left over" }).envelope.id;
  w.n.sweepStaleRows();
  assert.equal((w.n.store.db.prepare("SELECT release_reason FROM identity_leases WHERE name='t80-worker'").get() as { release_reason: string }).release_reason, "dead");
  assert.deepEqual(settleEphemeral(w.n), [{ name: "t80-worker", moved: 1 }]); // the daemon's next entry in the same pass
  assert.deepEqual(w.deliveries(unread), [`${w.office}:delivered`]);
  assert.equal(isRetired(w.n, "t80-worker"), true);
  assert.deepEqual(w.list({ includeRetired: true }).identities.filter((i) => i.task === "T80").map((i) => i.name), ["t80-worker"]);
});

test("T1162 AC3: the list shows live and persistent mailboxes and counts the rest; presence carries lifetime, role and task", async (t) => {
  const w = lifetimeWorld(t);
  w.live("dev", "developer");
  w.n.setMailboxKind("t77-worker", { role: "worker", task: "T77" }, { agent: "boss" });
  w.live("t77-worker");
  w.n.setMailboxKind("t78-worker", { task: "T78" }, { agent: "boss" });
  const gone = w.live("t78-worker");
  w.leases().release("t78-worker", gone.token);
  w.n.setMailboxKind("archivist", { lifetime: "persistent", role: "archivist" }, { owner: true });
  w.n.registerAgent("archivist"); // persistent, and nobody has held it yet

  const shown = w.list();
  assert.deepEqual(shown.mailbox_lifetimes, ["persistent", "ephemeral"]);
  assert.deepEqual(shown.identities.map((i) => [i.name, i.lifetime, i.role, i.task]), [
    ["archivist", "persistent", "archivist", null], ["boss", "persistent", "lead", null], ["dev", null, "developer", null], ["t77-worker", "ephemeral", "worker", "T77"],
  ]);
  assert.equal(shown.hidden, 1, "the released worker is counted, not listed");
  const all = w.list({ includeRetired: true });
  assert.deepEqual([all.hidden, all.identities.find((i) => i.name === "t78-worker")?.task], [0, "T78"]);

  const view = presenceView(w.n, w.now);
  const row = (name: string) => { const { ttl_seconds, project_ids, harness, ...a } = view.agents.find((x) => x.name === name)!; return a; };
  assert.deepEqual(row("boss"), { name: "boss", status: "online", note: "lead", lifetime: "persistent", role: "lead" });
  assert.deepEqual(row("dev"), { name: "dev", status: "online", note: "developer", role: "developer" });
  assert.deepEqual(row("t77-worker"), { name: "t77-worker", status: "online", lifetime: "ephemeral", role: "worker", task: "T77" });
  assert.deepEqual(row("t78-worker"), { name: "t78-worker", status: "away", lifetime: "ephemeral", task: "T78" });
  assert.deepEqual(row("archivist"), { name: "archivist", status: "away", lifetime: "persistent", role: "archivist" });
  w.n.registerAgent("never-held");
  assert.equal(presenceView(w.n, w.now).hidden, view.hidden + 1, "a mailbox nobody held is counted, not posted");

  // An older Nexus answers 400 to the new fields: the same post goes again in the old form, and it stays so until restart.
  const link = writeNexusLink(w.n.home, "11111111-2222-4333-8444-555555555555", "http://127.0.0.1:9");
  const bodies: { agents: Record<string, unknown>[] }[] = [];
  const strict = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { agents: Record<string, unknown>[] };
    bodies.push(body);
    const unknown = body.agents.some((a) => "lifetime" in a || "role" in a || "task" in a);
    return unknown ? new Response(JSON.stringify({ error: { code: "invalid_request" } }), { status: 400 }) : Response.json({ data: { accepted: body.agents.length } });
  }) as unknown as typeof fetch;
  const hasKind = (b: { agents: Record<string, unknown>[] }) => b.agents.some((a) => "lifetime" in a || "role" in a || "task" in a);
  const r = await postPresence(w.n, link, view.agents, { fetch: strict });
  assert.deepEqual([r.ok, r.posts, r.kindDropped, r.accepted], [true, 2, true, view.agents.length]);
  assert.deepEqual(bodies.map(hasKind), [true, false]);
  const oldKeys = new Set(bodies[1]!.agents.flatMap((a) => Object.keys(a)));
  assert.deepEqual([...oldKeys].sort(), ["harness", "name", "note", "project_ids", "status", "ttl_seconds"]);
  bodies.length = 0;
  assert.equal(await presenceTick(w.n, newPresenceTimer(), { fetch: strict, nowMs: w.now }), "posted");
  assert.deepEqual(bodies.map(hasKind), [false], "remembered: one post, old form");
  // A 400 that the old form gets as well has another cause: nothing is remembered.
  const relinked = writeNexusLink(w.n.home, "11111111-2222-4333-8444-555555555555", "http://127.0.0.1:9", new Date(w.now + 1000));
  const broken = (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch;
  assert.deepEqual(await postPresence(w.n, relinked, view.agents, { fetch: broken }).then((x) => [x.ok, x.posts, x.kindDropped]), [false, 2, true]);
  // A Nexus that knows the fields gets them (a new link asks again).
  const seen: PresenceAgent[][] = [];
  const current = (async (_url: unknown, init?: { body?: unknown }) => { seen.push((JSON.parse(String(init?.body)) as { agents: PresenceAgent[] }).agents); return Response.json({ data: { accepted: 1 } }); }) as unknown as typeof fetch;
  const ok = await postPresence(w.n, relinked, view.agents, { fetch: current });
  assert.deepEqual([ok.posts, ok.kindDropped], [1, false]);
  assert.deepEqual(seen[0]!.find((a) => a.name === "t77-worker")?.task, "T77");
});

test("T1162 AC4: no wake, claim or permission depends on the kind", (t) => {
  const w = lifetimeWorld(t);
  // The same mailbox, the same message, the same lease history; only the kind differs.
  let pid = 960_000;
  const observe = (name: string, kind: "persistent" | "ephemeral" | null) => {
    const holder = { pid: pid++, start: "birth-" + name, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: `s-${name}` };
    w.procs.set(holder.pid, { alive: true, start: holder.start });
    w.n.registerAgent(name, { role: "worker" }); noteProject(w.n.store, name, w.project, true);
    if (kind) w.n.setMailboxKind(name, { lifetime: kind, task: "T90" }, { owner: true });
    const lease = w.leases().claim(name, holder);
    const id = w.n.send({ from: "boss", to: [name], subject: "work", body: "work" }).envelope.id;
    const m = w.n.message(id)!;
    const wake = w.n.wakeDecision(m, name), policy = w.n.policyFor(m, name);
    const rival = { ...holder, pid: pid++, start: "birth-rival", sessionId: `s-rival-${name}` };
    w.procs.set(rival.pid, { alive: true, start: rival.start });
    let heldClaim = "claimed";
    try { w.leases().claim(name, rival); } catch (e) { heldClaim = (e as { code?: string }).code ?? "error"; }
    const claimableHeld = w.named(name)!.claimable;
    w.leases().release(name, lease.token);
    const claimableReleased = w.named(name, { includeRetired: true })!.claimable;
    const reclaimed = w.leases().claim(name, rival);
    return { wake: { allowed: wake.allowed, via: wake.via }, level: policy.level, heldClaim, claimableHeld, claimableReleased, reclaimed: typeof reclaimed.token === "string" };
  };
  const unset = observe("w-unset", null), persistent = observe("w-perst", "persistent"), ephemeral = observe("w-ephem", "ephemeral");
  assert.deepEqual(persistent, unset);
  assert.deepEqual(ephemeral, unset);
  assert.equal(unset.heldClaim !== "claimed", true, "a held mailbox refuses a rival claim, whatever its kind");
  assert.deepEqual([unset.claimableHeld, unset.claimableReleased, unset.reclaimed], [false, true, true]);
});

test("T1162: agentmbx identity kind changes a mailbox inside the lead's own lease and refuses everyone else", (t) => {
  const w = lifetimeWorld(t, true);
  w.live("dev", "developer");
  w.live("t9-worker", "worker", true);
  const kind = (...args: string[]) => cli(w.n.home, "identity", "kind", ...args);
  const asBoss = ["--as", "boss", "--cli", "claude", "--session", "s-boss"];
  assert.equal(kind("dev", ...asBoss).status, 2, "nothing to set is a usage error");
  const set = kind("dev", "--lifetime", "persistent", "--task", "T5", ...asBoss, "--json");
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(JSON.parse(set.stdout), { name: "dev", lifetime: "persistent", role: "developer", task: "T5" });
  const cleared = kind("dev", "--role", "reviewer", "--task", "none", ...asBoss);
  assert.equal(cleared.stdout, "dev: persistent, role reviewer\n", cleared.stderr);
  assert.equal(kind("dev", "--lifetime", "forever", ...asBoss).status, 2);
  // A worker inside its own lease cannot make itself persistent.
  const self = kind("t9-worker", "--lifetime", "persistent", "--as", "t9-worker", "--cli", "claude", "--session", "s-t9-worker");
  assert.equal(self.status, 1, self.stderr);
  assert.match(self.stderr, /only the lead of t9-worker's project or the owner/);
  // A name typed without its lease is nobody.
  assert.notEqual(kind("dev", "--lifetime", "ephemeral", "--as", "dev").status, 0);
  assert.deepEqual([w.n.mailboxKind("dev"), w.n.mailboxKind("t9-worker").lifetime], [{ lifetime: "persistent", role: "reviewer", task: null }, null]);
  // The text list counts what it leaves out; --all shows it.
  w.n.setMailboxKind("t8-worker", { task: "T8" }, { owner: true });
  w.leases().release("t8-worker", w.live("t8-worker").token);
  const listed = cli(w.n.home, "identity", "list").stdout, all = cli(w.n.home, "identity", "list", "--all").stdout;
  assert.match(listed, /\n\+ 1 more \(--all shows them\)\n$/);
  assert.doesNotMatch(listed, /t8-worker/);
  assert.match(all, /\nt8-worker\t/);
  assert.doesNotMatch(all, /more \(/);
  // T1172: names that identity prune retired are said to be that.
  w.n.store.set("retired:t8-worker", new Date(w.now).toISOString());
  assert.match(cli(w.n.home, "identity", "list").stdout, /\n\+ 1 more, 1 retired \(--all shows them\)\n$/);
  assert.equal(JSON.parse(cli(w.n.home, "identity", "list", "--json").stdout).hidden_retired, 1);
});

test("T1162: a role is only a label: a self-labelled lead is not persistent, an appointed lead is", (t) => {
  const w = lifetimeWorld(t);
  // What mbx_identity register leaves for a session that calls itself lead: the role, and no appointment.
  w.live("pretender", "lead");
  w.n.store.db.prepare("INSERT INTO identities (name, role, description, registered_at, registered_by) VALUES ('pretender', 'lead', NULL, ?, NULL)").run(new Date(w.now).toISOString());
  const everywhere = (name: string) => {
    const listed = w.named(name)!, posted = presenceView(w.n, w.now).agents.find((a) => a.name === name)!;
    return { kind: w.n.mailboxKind(name), listed: [listed.lifetime, listed.role], posted: [posted.lifetime ?? null, posted.role ?? null] };
  };
  assert.deepEqual(everywhere("pretender"), { kind: { lifetime: null, role: "lead", task: null }, listed: [null, "lead"], posted: [null, "lead"] });
  assert.deepEqual(everywhere("boss"), { kind: { lifetime: "persistent", role: "lead", task: null }, listed: ["persistent", "lead"], posted: ["persistent", "lead"] });
  // Nor does a role recorded with the kind: only a lifetime the lead or the owner recorded, or an appointment, counts.
  assert.equal(w.n.setMailboxKind("pretender", { role: "lead" }, { owner: true }).lifetime, null);
  assert.equal(w.n.setMailboxKind("t70-helper", { role: "lead", task: "T70" }, { agent: "pretender" }).lifetime, "ephemeral");
  assert.throws(() => w.n.setMailboxKind("pretender", { lifetime: "persistent" }, { agent: "pretender" }), denied);
  assert.deepEqual(everywhere("pretender").listed, [null, "lead"]);
  w.n.setMailboxKind("pretender", { lifetime: "persistent" }, { agent: "boss" });
  assert.deepEqual([everywhere("pretender").kind.lifetime, everywhere("pretender").listed[0], everywhere("pretender").posted[0]], ["persistent", "persistent", "persistent"]);
});

test("T1162: a kind that changes while the handover is planned survives and no mail moves; only: settles one mailbox", (t) => {
  const w = lifetimeWorld(t);
  const released = (name: string) => {
    w.n.setMailboxKind(name, { task: "T83" }, { agent: "boss" });
    const lease = w.live(name);
    const unread = w.n.send({ from: "outsider", to: [name], subject: "left over", body: "left over" }).envelope.id;
    w.leases().release(name, lease.token);
    return unread;
  };
  const holders = (id: string) => w.deliveries(id).map((d) => d.split(":")[0]);
  const mail: Record<string, string> = {};
  for (const [name, change] of [["t83-worker", { lifetime: "persistent" }], ["t84-worker", { task: "T99" }]] as const) {
    mail[name] = released(name);
    // The plan's process read stands in for the moment between planning and the move: the owner changes the kind there.
    let changed = false;
    const during = (pid: number) => { if (!changed) { changed = true; w.n.setMailboxKind(name, change, { owner: true }); } return w.inspect(pid); };
    assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: during, only: name }), []);
    assert.equal(changed, true, "the plan read a process");
    assert.deepEqual([holders(mail[name]!), isRetired(w.n, name)], [[name], false]);
  }
  assert.deepEqual(w.n.mailboxKind("t83-worker"), { lifetime: "persistent", role: null, task: "T83" });
  assert.deepEqual(w.n.mailboxKind("t84-worker"), { lifetime: "ephemeral", role: null, task: "T99" });
  // only: one mailbox. The other released ones wait for the sweep.
  mail["t85-worker"] = released("t85-worker");
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect, only: "t85-worker" }), [{ name: "t85-worker", moved: 1 }]);
  assert.deepEqual([holders(mail["t85-worker"]!), holders(mail["t84-worker"]!)], [[w.office], ["t84-worker"]]);
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect, only: "boss" }), [], "a mailbox that is not ephemeral is left alone");
  // The next pass ends the one that is still ephemeral, with its new task, and never the one made persistent.
  assert.deepEqual(settleEphemeral(w.n, w.now, { inspect: w.inspect }), [{ name: "t84-worker", moved: 1 }]);
  assert.deepEqual([w.n.mailboxKind("t84-worker").task, holders(mail["t83-worker"]!), isRetired(w.n, "t83-worker")], ["T99", ["t83-worker"], false]);
});

test("T1162: mbx_identity release hands an ephemeral mailbox over at once; a persistent one keeps its mail", async (t) => {
  const w = lifetimeWorld(t);
  const clients: Client[] = [];
  type Out = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
  /** A real session: an MCP server in the project folder that holds `agent`. */
  const connect = async (agent: string) => {
    const c = new Client({ name: `lifetime-${agent}`, version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], cwd: w.project,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: w.n.home, MBX_CLI: "claude", MBX_AGENT: agent, MBX_NO_DESKTOP: "1", MBX_CHANNEL: "0" } as Record<string, string> }));
    clients.push(c);
    const call = async (name: string, args: Record<string, unknown> = {}) => await c.callTool({ name, arguments: args }) as Out;
    if ((await call("mbx_whoami")).structuredContent?.agent !== agent) {
      const made = await call("mbx_identity", { action: "register", name: agent, role: "worker" });
      assert.notEqual(made.isError, true, JSON.stringify(made.content));
    }
    noteProject(w.n.store, agent, w.project, true);
    return call;
  };
  try {
    const holders = (id: string) => w.deliveries(id).map((d) => d.split(":")[0]);
    const count = (table: string) => (w.n.store.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
    const worker = await connect("t77-worker"), keeper = await connect("keeper");
    w.n.setMailboxKind("t77-worker", { task: "T77" }, { agent: "boss" });
    w.n.setMailboxKind("keeper", { lifetime: "persistent" }, { agent: "boss" });
    const unread = w.n.send({ from: "outsider", to: ["t77-worker"], subject: "left over", body: "left over" }).envelope.id;
    const done = w.n.send({ from: "outsider", to: ["t77-worker"], subject: "done", body: "done" }).envelope.id;
    w.n.ack(done, "t77-worker");
    const kept = w.n.send({ from: "outsider", to: ["keeper"], subject: "kept", body: "kept" }).envelope.id;
    assert.deepEqual([holders(unread), w.named("t77-worker")?.lifetime], [["t77-worker"], "ephemeral"]);
    const before = [count("messages"), count("deliveries")];

    const released = await worker("mbx_identity", { action: "release" });
    assert.notEqual(released.isError, true, JSON.stringify(released.content));
    // Right after the call, with no sweep: the unread copy is the project mailbox's, from the same sender; nothing is deleted.
    assert.deepEqual(holders(unread), [w.office]);
    assert.equal(w.n.message(unread)?.from_addr, "outsider@alpha");
    assert.deepEqual(holders(done), ["t77-worker"], "settled history stays");
    assert.deepEqual([count("messages"), count("deliveries")], before);
    assert.equal(isRetired(w.n, "t77-worker"), true);
    assert.equal(w.named("t77-worker"), undefined, "it has left the list");
    assert.deepEqual(w.list({ includeRetired: true }).identities.filter((i) => i.task === "T77").map((i) => i.name), ["t77-worker"]);

    const letGo = await keeper("mbx_identity", { action: "release" });
    assert.notEqual(letGo.isError, true, JSON.stringify(letGo.content));
    assert.deepEqual([holders(kept), isRetired(w.n, "keeper"), w.named("keeper")?.lifetime], [["keeper"], false, "persistent"]);
  } finally { for (const c of clients) await c.close().catch(() => {}); }
});

test("T1162 AC3: identity list and the roster show held, idle and persistent mailboxes and count the dormant rest with its unread mail", (t) => {
  const w = lifetimeWorld(t, true); // boss is this process: the CLI below sees its lead held
  const dormant = (name: string, role?: string) => w.leases().release(name, w.live(name, role).token);
  dormant("dozing-mail", "developer"); dormant("dozing-plain", "developer");   // nobody set what they are
  dormant("archivist", "archivist");
  w.n.setMailboxKind("archivist", { lifetime: "persistent" }, { agent: "boss" });
  w.n.setMailboxKind("t77-worker", { task: "T77" }, { agent: "boss" });
  dormant("t77-worker");                                                       // an ended worker, not handed over yet
  for (const to of ["dozing-mail", "t77-worker", "archivist"]) w.n.send({ from: "outsider", to: [to], subject: "unread", body: "unread" });
  w.live("dev", "developer");                                                  // held, and nobody set what it is

  const shown = w.list({ current: true });
  assert.deepEqual(shown.identities.map((i) => [i.name, i.state, i.lifetime]), [["archivist", "available", "persistent"], ["boss", "held", "persistent"], ["dev", "held", null]]);
  assert.deepEqual([shown.hidden, shown.hidden_with_unread], [3, 2]);
  const all = w.list({ includeRetired: true, current: true });
  assert.deepEqual([all.identities.map((i) => i.name), all.hidden, all.hidden_with_unread], [["archivist", "boss", "dev", "dozing-mail", "dozing-plain", "t77-worker"], 0, 0]);
  assert.equal(all.identities.find((i) => i.name === "dozing-mail")!.unread, 1, "its unread mail is still there, and --all shows it");
  // The inventory other callers read, and a session start's offer of its directory's names, are not narrowed.
  assert.deepEqual(w.list().identities.map((i) => i.name), ["archivist", "boss", "dev", "dozing-mail", "dozing-plain"]);
  assert.match(formatUnboundStart(w.n.home, w.project), /dozing-mail role=developer .* unread=1/);
  // A lookup by name is not narrowed either.
  assert.deepEqual(listIdentityStatus(w.n.home, { now: w.now, inspect: w.inspect, current: true, project: w.project, releaseFor: "dozing-plain" }).identities.map((i) => i.name), ["dozing-plain"]);

  // The roster: the same rule, and the caller and the lead are always listed.
  const roster = (o: { all?: boolean; self?: string } = {}) => buildRoster(w.n, { project: w.project, now: w.now, inspect: w.inspect, ...o });
  assert.deepEqual([roster().agents.map((a) => a.name).sort(), roster().scope.hidden], [["archivist", "boss", "dev"], 3]);
  assert.deepEqual(roster({ self: "dozing-plain" }).agents.map((a) => a.name).sort(), ["archivist", "boss", "dev", "dozing-plain"]);
  assert.deepEqual([roster({ all: true }).agents.map((a) => a.name).sort(), roster({ all: true }).scope.hidden], [["archivist", "boss", "dev", "dozing-mail", "dozing-plain", "t77-worker"], 0]);

  // The command line: dev's fake process is not running, so the real list counts it as well.
  const text = cli(w.n.home, "identity", "list").stdout, json = JSON.parse(cli(w.n.home, "identity", "list", "--json").stdout);
  assert.match(text, /\narchivist\t[^\n]*\nboss\t[^\n]*\n\+ 4 more, 2 with unread mail \(--all shows them\)\n$/);
  assert.deepEqual([json.identities.map((i: { name: string }) => i.name), json.hidden, json.hidden_with_unread], [["archivist", "boss"], 4, 2]);
  const allText = cli(w.n.home, "identity", "list", "--all").stdout;
  for (const name of ["dozing-mail", "dozing-plain", "t77-worker", "dev"]) assert.match(allText, new RegExp(`\\n${name}\\t`));
  assert.doesNotMatch(allText, /more/);
});
