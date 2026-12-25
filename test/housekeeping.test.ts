// Store durability: bounded online housekeeping (audit/wakes trimming, hot indexes), batched retention, the wake
// brake's index-friendly query, and the maintenance command. Field case: Keaton's Mac mini store, 731 MB with 744k
// audit and 178k wake rows that were never trimmed and had no index (2026-12-10).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { housekeep, storeFootprint, HOT_INDEXES, HOUSEKEEPING_DEFAULTS } from "../src/housekeeping.ts";
import { prune, pruneBatched } from "../src/retention.ts";
import { doctor } from "../src/doctor.ts";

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

// ---- PR #409 review follow-up: B1 (short busy wait), N1 (kept audit kinds), N3 (tombstone sweep), N4 (holds, cutoff) ----

test("B1: with the default 5 s busy timeout, a pass behind another writer returns busy within about one short (150 ms) busy wait, calibrated on this runner, and restores the timeout", (t) => {
  const f = fixture(t);
  f.seed([[200, 40 * DAY]], [[50, 3 * DAY]]);
  const timeoutOf = () => Number((f.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout);
  assert.equal(timeoutOf(), 5000, "the store's default");
  const holder = new DatabaseSync(join(f.home, "mbx.db"));
  t.after(() => { try { holder.exec("ROLLBACK"); } catch { /* done */ } holder.close(); });
  holder.exec("BEGIN IMMEDIATE");
  // Runner calibration: one bare BEGIN IMMEDIATE on a separate connection with the same 150 ms busy timeout.
  // SQLite's default busy handler sleeps in growing steps and can overshoot the configured timeout, more so on a slow or
  // loaded runner (macos-15-intel: pruneBatched 528 ms in dry run 48633430507). The passes are timed against this
  // calibration instead of a fixed 500 ms, so the test still fails if a pass waits like the old 5 s default.
  const cal = new DatabaseSync(join(f.home, "mbx.db"));
  t.after(() => { try { cal.close(); } catch { /* closed */ } });
  cal.exec(`PRAGMA busy_timeout=${HOUSEKEEPING_DEFAULTS.busyTimeoutMs}`);
  const cal0 = performance.now();
  assert.throws(() => cal.exec("BEGIN IMMEDIATE"), "the holder owns the writer slot");
  const calMs = performance.now() - cal0;
  const hk0 = performance.now(); const h = housekeep(f.node.store);
  const hkMs = performance.now() - hk0;
  const pb0 = performance.now(); const p = pruneBatched(f.node.store, 30);
  const pbMs = performance.now() - pb0;
  // One short busy wait per pass: allow twice the calibrated wait plus 100 ms of fixed overhead, floored at 1000 ms
  // because a single calibration sample can undershoot on a loaded runner (macos-15-intel release run 49751925633:
  // housekeep 734 ms vs bound 682 ms). The old 5 s default wait still fails the < 2500 ms assertion below.
  const bound = Math.max(2 * calMs + 100, 1000);
  const detail = (name: string, ms: number) => `${name} took ${ms.toFixed(0)} ms; one calibrated 150 ms busy wait took ${calMs.toFixed(0)} ms, bound ${bound.toFixed(0)} ms`;
  assert.equal(h.busy, true); assert.equal(h.more, true);
  assert.ok(hkMs < bound, detail("housekeep", hkMs));
  assert.equal(p.busy, true);
  assert.ok(pbMs < bound, detail("pruneBatched", pbMs));
  assert.ok(pbMs < 2500 && hkMs < 2500, "a busy pass must stay far below the connection's 5 s default wait");
  assert.equal(timeoutOf(), 5000, "the connection's own busy timeout is restored");
  holder.exec("ROLLBACK");
  assert.equal(housekeep(f.node.store).audit.deleted, 200);
});

test("N1: audit kinds read by rename backfill, receipts and the policy view survive the trim; telemetry is trimmed", (t) => {
  const f = fixture(t);
  const old = iso(60 * DAY);
  const keep = ["agent.renamed", "peer_action", "yolo_allow", "policy.sync", "owner.grant", "principal.owner_adopted"];
  const trim = ["wake", "wake.attempt", "provenance.exposure_observed", "codex.queue.cleanup_failed", "catchup.advance"];
  f.node.store.tx(() => { const a = f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,NULL)"); for (const e of [...keep, ...trim]) a.run(old, e); });
  const dry = housekeep(f.node.store, { dryRun: true });
  assert.equal(dry.audit.eligible, trim.length, "the dry run counts only trimmable rows");
  const r = housekeep(f.node.store);
  assert.equal(r.audit.deleted, trim.length);
  const left = (f.db.prepare("SELECT event FROM audit WHERE at = ? ORDER BY event").all(old) as { event: string }[]).map(x => x.event).sort();
  assert.deepEqual(left, [...keep].sort());
});

test("N3: the tombstone sweep takes no write transaction when nothing is eligible", (t) => {
  const m = mail(t);
  const id = m.send("recent"); m.ack(id); m.age(id, 2);
  m.db.exec("CREATE TEMP TABLE writes (n INTEGER); CREATE TEMP TRIGGER main_writes AFTER INSERT ON messages BEGIN INSERT INTO writes VALUES (1); END;");
  // Count writer-slot acquisitions by the data version seen from another connection.
  const other = new DatabaseSync(join(m.home, "mbx.db")); t.after(() => other.close());
  const dv = () => Number((other.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
  const before = dv();
  const r = pruneBatched(m.node.store, 30);
  assert.equal(r.messages, 0);
  assert.equal(dv(), before, "no commit on the store when neither tombstones nor mail are eligible");
  // With an old tombstone to forget, the sweep does write.
  m.db.prepare("INSERT INTO pruned_ids (id, pruned_at) VALUES ('ancient', ?)").run(iso(40 * DAY));
  const b2 = dv();
  pruneBatched(m.node.store, 30);
  assert.notEqual(dv(), b2);
  assert.equal(m.n("SELECT count(*) n FROM pruned_ids WHERE id='ancient'"), 0);
});

test("N4: online retention keeps mail held by the outbox or an unsettled relay row, and keeps mail exactly at the cutoff", (t) => {
  const m = mail(t);
  const now = Date.now();
  const held = m.send("outbox"); m.ack(held); m.age(held, 40);
  m.db.prepare("INSERT INTO outbox (msg_id, host, attempts, next_at, created_at) VALUES (?, 'beta', 0, ?, ?)").run(held, iso(0), iso(40 * DAY));
  const relay = m.send("relay"); m.ack(relay); m.age(relay, 40);
  m.db.prepare("INSERT INTO relay_sent (msg_id, host, relay, target_pubkey, epoch, seq, accept, sig, queued_at, accepted_at, deadline_at, state) VALUES (?, 'beta', 'r', 'pk', 'e', 1, 'a', 's', ?, ?, ?, 'relay-accepted')")
    .run(relay, iso(40 * DAY), iso(40 * DAY), iso(0));
  const settledRelay = m.send("relaysettled"); m.ack(settledRelay); m.age(settledRelay, 40);
  m.db.prepare("INSERT INTO relay_sent (msg_id, host, relay, target_pubkey, epoch, seq, accept, sig, queued_at, accepted_at, deadline_at, state) VALUES (?, 'beta', 'r', 'pk', 'e', 2, 'a', 's', ?, ?, ?, 'settled')")
    .run(settledRelay, iso(40 * DAY), iso(40 * DAY), iso(0));
  const edge = m.send("edge"); m.ack(edge);
  const cutoff = new Date(now - 30 * DAY).toISOString();
  m.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(cutoff, edge);
  m.db.prepare("UPDATE deliveries SET updated_at=? WHERE msg_id=?").run(cutoff, edge);
  const older = m.send("older"); m.ack(older);
  const justBefore = new Date(now - 30 * DAY - 1000).toISOString();
  m.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(justBefore, older);
  m.db.prepare("UPDATE deliveries SET updated_at=? WHERE msg_id=?").run(justBefore, older);
  const r = pruneBatched(m.node.store, 30, { now });
  const left = new Set((m.db.prepare("SELECT id FROM messages").all() as { id: string }[]).map(x => x.id));
  assert.ok(left.has(held), "outbox hold");
  assert.ok(left.has(relay), "unsettled relay hold");
  assert.ok(!left.has(settledRelay), "a settled relay row does not hold mail");
  assert.ok(left.has(edge), "received exactly at the cutoff is kept (< cutoff only)");
  assert.ok(!left.has(older), "received just before the cutoff is pruned");
  assert.equal(r.messages, 2);
});

test("elapsed_ms is reported on a successful pass, not only on the busy path (re-review of 51f4236)", (t) => {
  const f = fixture(t);
  f.seed([[50, 40 * DAY]], []);
  let t0 = 0; const clock = () => (t0 += 7); // every read of the budget clock advances 7 ms
  const r = housekeep(f.node.store, { clock });
  assert.equal(r.busy, false); assert.equal(r.audit.deleted, 50);
  assert.ok(r.elapsed_ms > 0, "successful housekeep reported elapsed_ms " + r.elapsed_ms);
  const dry = housekeep(f.node.store, { dryRun: true, clock });
  assert.ok(dry.elapsed_ms > 0, "successful dry run reported elapsed_ms " + dry.elapsed_ms);
});

test("N4: online retention keeps a 'delivered' (not acked) message", (t) => {
  const m = mail(t);
  const delivered = m.send("delivered"); m.age(delivered, 40);
  m.db.prepare("UPDATE deliveries SET state='delivered' WHERE msg_id=?").run(delivered);
  const acked = m.send("acked"); m.ack(acked); m.age(acked, 40);
  assert.equal(m.n("SELECT count(*) n FROM deliveries WHERE msg_id=? AND state='delivered'", delivered), 1);
  const r = pruneBatched(m.node.store, 30);
  assert.equal(r.messages, 1);
  const left = (m.db.prepare("SELECT id FROM messages").all() as { id: string }[]).map(x => x.id);
  assert.ok(left.includes(delivered), "delivered, not acked: kept");
  assert.ok(!left.includes(acked), "acked and old: pruned");
});

test("N4: hot indexes are built at exactly indexMaxRows and deferred one row above", (t) => {
  const f = fixture(t);
  f.seed([[100, HOUR]], [[100, 10 * 60_000]]);
  f.db.exec(HOT_INDEXES.find(i => i.name === "mailbox_visibility_message")!.sql); // an empty table is under any limit; built here so the pass below writes no audit row of its own
  const over = housekeep(f.node.store, { indexMaxRows: 99 });
  assert.deepEqual(over.indexes.deferred.sort(), ["audit_event_at", "wakes_agent_at"]);
  assert.deepEqual(over.indexes.created, [], "nothing else is built; the retention index was already there");
  const at = housekeep(f.node.store, { indexMaxRows: 100 });
  assert.deepEqual(at.indexes.created.sort(), ["audit_event_at", "wakes_agent_at"]);
});

test("follow-up (a): an unresolved relay rotation failure older than 30 days keeps doctor's warning through the audit trim", async (t) => {
  const f = fixture(t);
  const relay = "https://relay.example.test";
  const old = process.env.MBX_RELAY_URL; process.env.MBX_RELAY_URL = relay;
  t.after(() => { if (old === undefined) delete process.env.MBX_RELAY_URL; else process.env.MBX_RELAY_URL = old; });
  // one rotation on record that the relay has not taken (kv relay-rotations:<relay> stays 0)
  f.node.rotateKeys();
  const failedAt = iso(60 * DAY);
  f.node.store.tx(() => {
    f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,?)").run(failedAt, "relay.rotate_failed", JSON.stringify({ relay, status: 503 }));
    const a = f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,NULL)");
    for (let i = 0; i < 300; i++) a.run(iso(60 * DAY + i), "wake");
  });
  const ctx = { home: f.home, cmd: ["agentmbx"], which: () => null, useClis: false };
  const warning = async () => (await doctor(ctx, f.home, { peerTimeoutMs: 200 })).map(c => c.label).find(l => l.includes("has not taken this host's key rotation"));
  const before = await warning();
  assert.ok(before, "doctor warns before the trim");
  housekeep(f.node.store);
  assert.equal(f.n("SELECT count(*) n FROM audit WHERE event='relay.rotate_failed'"), 1, "the trim keeps relay.rotate_failed");
  assert.equal(f.n("SELECT count(*) n FROM audit WHERE event='wake' AND at < ?", iso(30 * DAY)), 0, "old telemetry is trimmed");
  assert.equal(await warning(), before, "doctor gives the same warning after the trim");
});

test("follow-up (a): doctor's latest relay.rotate_failed lookup uses the audit_event_at index", (t) => {
  const f = fixture(t);
  housekeep(f.node.store);
  const plan = (f.db.prepare("EXPLAIN QUERY PLAN SELECT at, detail FROM audit WHERE event='relay.rotate_failed' ORDER BY at DESC LIMIT 1").all() as { detail: string }[]).map(r => r.detail).join(" | ");
  assert.match(plan, /audit_event_at/, plan);
});


test("T837: a new store is INCREMENTAL; an old store over a quarter free switches with one VACUUM, then returns freed pages in bounded steps", async (t) => {
  const { compactStore, storeSpace } = await import("../src/housekeeping.ts");
  const f = fixture(t);
  assert.equal(storeSpace(f.node.store).auto_vacuum, "incremental", "new stores are created incremental");
  // Model a pre-0.5.76 store: auto_vacuum off, then a prune that leaves most pages free.
  f.db.exec("PRAGMA auto_vacuum=NONE"); f.db.exec("VACUUM");
  assert.equal(storeSpace(f.node.store).auto_vacuum, "none");
  const pad = "x".repeat(4000);
  f.node.store.tx(() => { const a = f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,?)"); for (let i = 0; i < 3000; i++) a.run(iso(i), "test.pad", pad); });
  f.node.store.tx(() => f.db.prepare("DELETE FROM audit WHERE event='test.pad'").run());
  const before = storeSpace(f.node.store);
  assert.ok(before.free_fraction > 0.25, `fixture leaves most pages free (${before.free_fraction})`);
  const first = compactStore(f.node.store);
  assert.equal(first.vacuumed, true);
  assert.equal(first.after.auto_vacuum, "incremental");
  assert.equal(first.after.free_pages, 0);
  assert.ok(first.after.bytes < before.bytes / 2, `the file shrinks (${before.bytes} -> ${first.after.bytes})`);
  assert.equal(first.wal_truncated, true, "the WAL the VACUUM wrote is checkpointed and truncated");
  assert.equal(statSync(join(f.home, "mbx.db-wal")).size, 0);
  assert.ok(statSync(join(f.home, "mbx.db")).size <= first.after.bytes, "the main file itself is the compacted size");
  // Incremental from now on: a later prune's pages come back in bounded steps, no second VACUUM.
  f.node.store.tx(() => { const a = f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,?)"); for (let i = 0; i < 1000; i++) a.run(iso(i), "test.pad", pad); });
  f.node.store.tx(() => f.db.prepare("DELETE FROM audit WHERE event='test.pad'").run());
  const freed = storeSpace(f.node.store).free_pages;
  assert.ok(freed > 500, `pages are free after the prune (${freed})`);
  const step = compactStore(f.node.store, { stepPages: 100, budgetMs: 1 });
  assert.equal(step.vacuumed, false);
  assert.ok(step.released_pages >= 100 && step.released_pages < freed, `a 1 ms budget releases at least one step, not all (${step.released_pages} of ${freed})`);
  // T900: a pass whose budget is already spent (a slow runner) still releases one step.
  let tick = 0;
  const late = compactStore(f.node.store, { stepPages: 100, budgetMs: 1, clock: () => (tick += 5) });
  assert.ok(late.released_pages >= 1 && late.released_pages <= 100, `an expired budget still releases one step (${late.released_pages})`);
  const rest = compactStore(f.node.store, { budgetMs: 10_000 });
  assert.equal(rest.after.free_pages, 0, "further passes return the rest");
  // A store under the threshold and not yet incremental is left alone.
  const g = fixture(t);
  g.db.exec("PRAGMA auto_vacuum=NONE"); g.db.exec("VACUUM");
  assert.equal(compactStore(g.node.store).vacuumed, false, "nothing to gain: no VACUUM");
});
