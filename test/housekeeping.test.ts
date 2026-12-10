// Store durability: bounded online housekeeping (audit/wakes trimming, hot indexes), batched retention, the wake
// brake's index-friendly query, and the maintenance command. Field case: Keaton's Mac mini store, 731 MB with 744k
// audit and 178k wake rows that were never trimmed and had no index (2026-12-10).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { housekeep, storeFootprint, HOT_INDEXES } from "../src/housekeeping.ts";
import { prune, pruneBatched } from "../src/retention.ts";

process.env.MBX_NO_DESKTOP = "1";
const DAY = 86_400_000, HOUR = 3_600_000;
const tmp = (t: TestContext) => { const d = mkdtempSync(join(tmpdir(), "mbx-hk-")); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
function fixture(t: TestContext) {
  const home = tmp(t), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { try { node.close(); } catch { /* closed by the test */ } });
  const db = node.store.db;
  const n = (sql: string, ...a: string[]) => Number((db.prepare(sql).get(...a) as { n: number }).n);
  const seed = (audit: [number, number][], wakes: [number, number][]) => node.store.tx(() => {
    const a = db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,NULL)"), w = db.prepare("INSERT INTO wakes (agent,thread,at) VALUES (?,NULL,?)");
    for (const [count, ago] of audit) for (let i = 0; i < count; i++) a.run(iso(ago + i), "test.event");
    for (const [count, ago] of wakes) for (let i = 0; i < count; i++) w.run("lead", iso(ago + i));
  });
  return { home, node, db, n, seed };
}

test("trims audit older than 30 days and wakes older than 24 h in short batches; keeps recent rows; dry run writes nothing", (t) => {
  const f = fixture(t);
  f.seed([[500, 40 * DAY], [50, 1 * DAY]], [[300, 2 * DAY], [20, HOUR]]);
  const auditBefore = f.n("SELECT count(*) n FROM audit"), wakesBefore = f.n("SELECT count(*) n FROM wakes");
  const dry = housekeep(f.node.store, { dryRun: true });
  assert.equal(dry.audit.eligible, 500); assert.equal(dry.wakes.eligible, 300);
  assert.equal(f.n("SELECT count(*) n FROM audit"), auditBefore, "dry run deletes nothing");
  assert.deepEqual(dry.indexes.created, [], "dry run builds nothing");
  const real = housekeep(f.node.store, { batchRows: 64 });
  assert.equal(real.audit.deleted, 500); assert.equal(real.wakes.deleted, 300); assert.equal(real.more, false); assert.equal(real.busy, false);
  assert.equal(f.n("SELECT count(*) n FROM audit WHERE event='test.event'"), auditBefore - 500 - (auditBefore - 550));
  assert.equal(f.n("SELECT count(*) n FROM audit WHERE at < ?", iso(30 * DAY)), 0);
  assert.equal(f.n("SELECT count(*) n FROM wakes"), wakesBefore - 300);
  assert.equal(f.n("SELECT count(*) n FROM audit WHERE event='housekeeping'"), 1, "a real pass leaves one audit record");
  const again = housekeep(f.node.store);
  assert.equal(again.audit.deleted, 0); assert.equal(again.wakes.deleted, 0);
  assert.deepEqual(again.indexes.present.sort(), HOT_INDEXES.map(i => i.name).sort(), "indexes persist and are not rebuilt");
});

test("a pass stops at its time budget and the next pass resumes", (t) => {
  const f = fixture(t);
  f.seed([[1000, 40 * DAY]], []);
  let now = 0; const clock = () => (now += 10); // each check advances 10 ms
  const first = housekeep(f.node.store, { batchRows: 100, budgetMs: 45, clock });
  assert.equal(first.more, true); assert.ok(first.audit.deleted > 0 && first.audit.deleted < 1000, String(first.audit.deleted));
  assert.ok(first.indexes.deferred.length > 0, "index builds wait when the budget is spent");
  const second = housekeep(f.node.store, { batchRows: 100 });
  assert.equal(first.audit.deleted + second.audit.deleted, 1000); assert.equal(second.more, false);
});

test("hot indexes are built only on small tables, and the wake brake query uses wakes_agent_at", (t) => {
  const f = fixture(t);
  f.seed([[300, HOUR]], [[300, 10 * 60_000]]);
  const big = housekeep(f.node.store, { indexMaxRows: 100 });
  assert.deepEqual(big.indexes.deferred.sort(), ["audit_event_at", "wakes_agent_at"]);
  assert.deepEqual(storeFootprint(f.node.store).indexes_missing.sort(), ["audit_event_at", "wakes_agent_at"]);
  const ok = housekeep(f.node.store);
  assert.deepEqual(ok.indexes.created.sort(), ["audit_event_at", "wakes_agent_at"]);
  const plan = (f.db.prepare("EXPLAIN QUERY PLAN SELECT EXISTS(SELECT 1 FROM wakes WHERE agent=? AND at>?) n").all("lead", iso(30_000)) as { detail: string }[]).map(r => r.detail).join(" | ");
  assert.match(plan, /wakes_agent_at/, plan);
  const auditPlan = (f.db.prepare("EXPLAIN QUERY PLAN SELECT at FROM audit WHERE event='identity.claim' AND at>=?").all(iso(HOUR)) as { detail: string }[]).map(r => r.detail).join(" | ");
  assert.match(auditPlan, /audit_event_at/, auditPlan);
  assert.deepEqual(storeFootprint(f.node.store).indexes_missing, []);
});

test("the wake brake keeps its 30 s window with the EXISTS query", (t) => {
  const f = fixture(t);
  housekeep(f.node.store);
  const first = f.node.reserveWake("lead", "t1");
  assert.equal(first.brake, null);
  assert.match(String(f.node.reserveWake("lead", "t2").brake), /batched/);
  first.release!();
  assert.equal(f.node.reserveWake("lead", "t3").brake, null, "a released reservation frees the window");
  assert.equal(f.node.reserveWake("other", "t1").brake, null, "the window is per agent");
});

test("a busy store stops the pass without throwing; nothing is half-applied", (t) => {
  const f = fixture(t);
  f.seed([[200, 40 * DAY]], []);
  f.db.exec("PRAGMA busy_timeout=20");
  const holder = new DatabaseSync(join(f.home, "mbx.db"));
  t.after(() => { try { holder.exec("ROLLBACK"); } catch { /* done */ } holder.close(); });
  holder.exec("BEGIN IMMEDIATE");
  const r = housekeep(f.node.store);
  assert.equal(r.busy, true); assert.equal(r.more, true); assert.equal(r.audit.deleted, 0);
  holder.exec("ROLLBACK");
  const after = housekeep(f.node.store);
  assert.equal(after.audit.deleted, 200);
});

function mail(t: TestContext) {
  const f = fixture(t), node = f.node;
  const leases = new IdentityLeases(node.store);
  leases.claim("reader", { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-aaaa-aaaa-aaaa", cli: "test", sessionId: "test" });
  const send = (s: string) => node.send({ from: "sender", to: ["reader"], subject: s, body: "body-" + s }).envelope.id;
  const age = (id: string, days: number) => {
    node.store.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(iso(days * DAY), id);
    node.store.db.prepare("UPDATE deliveries SET updated_at=? WHERE msg_id=?").run(iso(days * DAY), id);
  };
  const ack = (id: string) => node.store.setDelivery(id, "reader", "acked");
  return { ...f, send, age, ack };
}

test("online retention deletes in batches with the same eligibility as prune()", (t) => {
  const a = mail(t), b = mail(t);
  const build = (m: ReturnType<typeof mail>) => {
    for (let i = 0; i < 7; i++) { const id = m.send("old" + i); m.ack(id); m.age(id, 40); }
    const unacked = m.send("oldunacked"); m.age(unacked, 40);
    const recent = m.send("recent"); m.ack(recent); m.age(recent, 5);
  };
  build(a); build(b);
  const one = prune(a.node.store, 30);
  const batched = pruneBatched(b.node.store, 30, { batchRows: 2 });
  assert.equal(one.messages, 7); assert.equal(batched.messages, 7); assert.equal(batched.batches, 4); assert.equal(batched.more, false);
  const subjects = (m: ReturnType<typeof mail>) => (m.db.prepare("SELECT subject FROM messages ORDER BY subject").all() as { subject: string }[]).map(r => r.subject);
  assert.deepEqual(subjects(b), subjects(a));
  assert.equal(b.node.search("body-old3").length, 0, "the full-text index forgets pruned mail");
  assert.equal(b.n("SELECT count(*) n FROM pruned_ids"), 7, "tombstones keep pruned ids from coming back as new");
  assert.ok(b.n("SELECT count(*) n FROM mailbox_pruned") >= 7, "replay positions leave tombstones");
});

test("online retention stops at its budget and resumes", (t) => {
  const m = mail(t);
  for (let i = 0; i < 6; i++) { const id = m.send("old" + i); m.ack(id); m.age(id, 40); }
  let now = 0; const clock = () => (now += 10);
  const first = pruneBatched(m.node.store, 30, { batchRows: 1, budgetMs: 25, clock });
  assert.equal(first.more, true); assert.ok(first.messages >= 1 && first.messages < 6);
  const second = pruneBatched(m.node.store, 30, { batchRows: 1 });
  assert.equal(first.messages + second.messages, 6);
});

test("agentmbx maintenance reports, trims and builds indexes; --dry-run changes nothing", (t) => {
  const f = fixture(t);
  f.seed([[120, 40 * DAY]], [[30, 3 * DAY]]);
  f.node.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args], { encoding: "utf8", timeout: 30000, env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1" } });
  const dry = run("maintenance", "--dry-run", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  const d = JSON.parse(dry.stdout);
  assert.equal(d.housekeeping.audit.eligible, 120); assert.equal(d.housekeeping.audit.deleted, 0); assert.equal(d.after.rows.audit, d.before.rows.audit);
  const real = run("maintenance");
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /trimmed audit 120/); assert.match(real.stdout, /wakes 30/); assert.match(real.stdout, /wakes_agent_at \(built\)/); assert.match(real.stdout, /retention off/);
});
