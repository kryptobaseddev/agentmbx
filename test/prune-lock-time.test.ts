// Retention lock time and the daemon's busy-store tolerance (branch fix/prune-lock-time).
// Field case (Keaton's Mac mini, AgentMBX 0.5.61, 2026-12-10, retention set to 30 days; 85k messages, 198k visibility rows):
//  1. a 500-message prune batch held the write lock 3.2-3.5 s (daemon passes 4030 and 3686 ms): mailbox_visibility.message_id
//     REFERENCES messages(id) and had no index, so with foreign_keys=ON every deleted message scanned the visibility table;
//  2. the daemon exited on "database is locked" in pullPolicies (an unhandled rejection) and launchd restarted it;
//  3. agentmbx maintenance --budget-ms was rejected as an unknown option.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MbxNode } from "../src/node.ts";
import { isStoreBusy, type Store } from "../src/store.ts";
import { HOT_INDEXES, housekeep, ensureRetentionIndex } from "../src/housekeeping.ts";
import { pruneBatched, PRUNE_PROBE_ROWS } from "../src/retention.ts";
import { busySkipCounts, noteBusySkip, resetBusySkips, tolerateBusy } from "../src/daemon-guard.ts";
import { isBusyError } from "../src/logs.ts";
import { pullPolicies } from "../src/http.ts";

process.env.MBX_NO_DESKTOP = "1";
const DAY = 86_400_000;
const VISIBILITY_INDEX = "mailbox_visibility_message";
const tmp = (t: TestContext) => { const d = mkdtempSync(join(tmpdir(), "mbx-plt-")); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return d; };
function fixture(t: TestContext, home = tmp(t)) {
  const node = new MbxNode(home, { host: "alpha" });
  t.after(() => { try { node.close(); } catch { /* closed by the test */ } });
  return { home, node, db: node.store.db, store: node.store };
}
const count = (db: Store["db"], sql: string, ...a: string[]) => Number((db.prepare(sql).get(...a) as { n: number }).n);
const hasIndex = (db: Store["db"], name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;

/** n acked, settled local messages (40 days old), each delivered to two agents: two mailbox_visibility rows apiece. */
function seedMail(node: MbxNode, n: number) {
  const db = node.store.db, old = new Date(Date.now() - 40 * DAY).toISOString();
  node.store.tx(() => {
    const m = db.prepare("INSERT INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at) VALUES (?,?,?,?,NULL,'message',?,?,'{}','local','local',NULL,?)");
    const d = db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,'acked',?,NULL)");
    for (let i = 0; i < n; i++) {
      const id = "m" + String(i).padStart(6, "0");
      m.run(id, old, "sender", "t" + (i % 500), "subject " + i, "body text number " + i + " lorem ipsum dolor sit amet", old);
      d.run(id, "alice", old); d.run(id, "bob", old);
    }
  });
}
/** Seed once (50k messages, 100k visibility rows) and hand each test its own copy of that store. */
let template: string | undefined;
function seeded(t: TestContext) {
  if (!template) {
    template = mkdtempSync(join(tmpdir(), "mbx-plt-seed-"));
    const node = new MbxNode(template, { host: "alpha" });
    seedMail(node, 50_000);
    node.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    node.close();
    process.on("exit", () => { try { rmSync(template!, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  const home = tmp(t);
  cpSync(template, home, { recursive: true });
  return fixture(t, home);
}
/** Time every write transaction of a store from the outside (BEGIN IMMEDIATE to COMMIT). */
function trackTx(store: Store): number[] {
  const holds: number[] = [], orig = store.tx.bind(store);
  (store as unknown as { tx: unknown }).tx = (fn: () => unknown) => { const t0 = performance.now(); try { return orig(fn); } finally { holds.push(performance.now() - t0); } };
  return holds;
}
/** Runner calibration, as in #423: one failed BEGIN IMMEDIATE behind a held writer slot with a 150 ms busy timeout. SQLite's busy
 *  handler can overshoot the timeout on a slow or loaded runner, and the lock-hold bound moves with it. The bound never drops
 *  below 600 ms, so scheduler noise on a loaded runner passes while a hold near a second (seconds when unindexed) still fails. */
function calibrate(home: string): number {
  const holder = new DatabaseSync(join(home, "mbx.db")), cal = new DatabaseSync(join(home, "mbx.db"));
  try {
    holder.exec("BEGIN IMMEDIATE"); cal.exec("PRAGMA busy_timeout=150");
    const t0 = performance.now();
    assert.throws(() => cal.exec("BEGIN IMMEDIATE"));
    return performance.now() - t0;
  } finally { try { holder.exec("ROLLBACK"); } catch { /* done */ } holder.close(); cal.close(); }
}

test("lock hold: pruning a 50k-message store never holds the write lock anywhere near a second (index built first), calibrated on this runner", { timeout: 120_000 }, (t) => {
  const f = seeded(t);
  assert.equal(count(f.db, "SELECT count(*) n FROM mailbox_visibility"), 100_000);
  assert.equal(hasIndex(f.db, VISIBILITY_INDEX), false, "a store from 0.5.61 has no index on mailbox_visibility(message_id)");
  const calMs = calibrate(f.home), bound = Math.max(2 * calMs + 100, 600);
  const holds = trackTx(f.store);
  const r = pruneBatched(f.store, 30, { budgetMs: 4000, pauseMs: 0 });
  const max = Math.max(...holds);
  const detail = `longest write transaction ${max.toFixed(0)} ms (pass reported ${r.max_tx_ms} ms); one calibrated 150 ms busy wait took ${calMs.toFixed(0)} ms, bound ${bound.toFixed(0)} ms`;
  assert.ok(r.messages >= 1000 && r.batches >= 3, "the pass made real progress: " + JSON.stringify(r));
  assert.equal(hasIndex(f.db, VISIBILITY_INDEX), true, "the pass built the retention index before its first delete");
  assert.ok(max < bound, detail);
  assert.ok(r.max_tx_ms < bound, detail);
  assert.equal(count(f.db, "SELECT count(*) n FROM mailbox_visibility"), 2 * (50_000 - r.messages), "every pruned message took its two visibility rows with it");
  assert.equal(count(f.db, "SELECT count(*) n FROM pruned_ids"), r.messages);
});

test("lock hold: with the index missing the batch size alone keeps each transaction short (it shrinks instead of locking for seconds)", { timeout: 120_000 }, (t) => {
  const f = seeded(t);
  const calMs = calibrate(f.home), bound = Math.max(2 * calMs + 100, 600);
  const holds = trackTx(f.store);
  const r = pruneBatched(f.store, 30, { budgetMs: 3000, pauseMs: 0, ensureIndex: false });
  const max = Math.max(...holds);
  assert.equal(hasIndex(f.db, VISIBILITY_INDEX), false, "ensureIndex:false builds nothing");
  assert.ok(r.messages > 0 && r.batches >= 3, JSON.stringify(r));
  assert.ok(max < bound, `longest write transaction ${max.toFixed(0)} ms, bound ${bound.toFixed(0)} ms (calibrated busy wait ${calMs.toFixed(0)} ms)`);
  // Without the index one message costs a scan of 100k visibility rows (about 3 ms), so a 500-row batch cannot fit 100 ms on any runner.
  assert.ok(r.shrunk > 0 && r.batch_rows < 500, "the batch size adapted to the measured cost: " + JSON.stringify(r));
});

test("every foreign key child column of every table has an index, and the retention deletes search instead of scanning", (t) => {
  const f = fixture(t);
  const uncovered = () => {
    const out: string[] = [];
    for (const { name } of f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
      const fks = f.db.prepare("SELECT \"from\" col FROM pragma_foreign_key_list(?)").all(name) as { col: string }[];
      const info = f.db.prepare("SELECT name, type, pk FROM pragma_table_info(?)").all(name) as { name: string; type: string; pk: number }[];
      const leading = new Set<string>();
      for (const ix of f.db.prepare("SELECT name FROM pragma_index_list(?)").all(name) as { name: string }[])
        for (const c of f.db.prepare("SELECT name FROM pragma_index_info(?) WHERE seqno=0").all(ix.name) as { name: string }[]) leading.add(c.name);
      if (info.filter(c => c.pk).length === 1) { const pk = info.find(c => c.pk)!; if (pk.type.toUpperCase() === "INTEGER") leading.add(pk.name); }
      for (const { col } of fks) if (!leading.has(col)) out.push(name + "." + col);
    }
    return out;
  };
  const plan = (sql: string) => (f.db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(r => r.detail).join(" | ");
  const fkCheck = "SELECT 1 FROM mailbox_visibility WHERE message_id = 'x'", bulk = "DELETE FROM mailbox_visibility WHERE message_id IN (SELECT id FROM messages WHERE received_at < 'z')";
  assert.deepEqual(uncovered(), ["mailbox_visibility.message_id"], "a fresh store still has the one unindexed foreign key until the first housekeeping or prune pass");
  assert.match(plan(fkCheck), /SCAN mailbox_visibility/, "this is the scan each deleted message paid for");
  housekeep(f.store);
  assert.deepEqual(uncovered(), [], "no foreign key column is left without a leading index");
  assert.match(plan(fkCheck), /SEARCH mailbox_visibility USING COVERING INDEX mailbox_visibility_message/);
  assert.match(plan(bulk), /SEARCH mailbox_visibility USING (COVERING )?INDEX mailbox_visibility_message/);
  assert.doesNotMatch(plan(bulk), /SCAN mailbox_visibility/);
  // The other table pruneBatched deletes by message id: deliveries leads its primary key with msg_id.
  assert.match(plan("DELETE FROM deliveries WHERE msg_id IN (SELECT id FROM messages)"), /SEARCH deliveries USING (COVERING )?INDEX sqlite_autoindex_deliveries_1/);
  assert.ok(HOT_INDEXES.some(i => i.name === VISIBILITY_INDEX), "housekeeping and doctor know the index");
  assert.equal(ensureRetentionIndex(f.store), "present");
});

test("ensureRetentionIndex builds the index once, leaves a store over its row limit alone, and a pass with nothing to delete builds nothing", (t) => {
  const f = fixture(t);
  seedMail(f.node, 20);
  assert.equal(ensureRetentionIndex(f.store, 39), "deferred", "40 visibility rows are over a limit of 39");
  assert.equal(hasIndex(f.db, VISIBILITY_INDEX), false);
  const quiet = fixture(t);
  assert.equal(pruneBatched(quiet.store, 30).messages, 0);
  assert.equal(hasIndex(quiet.db, VISIBILITY_INDEX), false, "no eligible mail: no index build, no write");
  assert.equal(ensureRetentionIndex(f.store), "built");
  assert.equal(ensureRetentionIndex(f.store), "present");
});

test("the batch starts small, doubles up to the ceiling while transactions are cheap, and still deletes exactly what prune() would", (t) => {
  const f = fixture(t);
  seedMail(f.node, 300);
  const r = pruneBatched(f.store, 30, { batchRows: 64, pauseMs: 0, txClock: () => 0 }); // an instant transaction every time
  // 8 + 16 + 32 + 64 + 64 + 64 + 52 = 300
  assert.equal(r.messages, 300); assert.equal(r.batches, 7); assert.equal(r.batch_rows, 64); assert.equal(r.shrunk, 0);
  assert.equal(PRUNE_PROBE_ROWS, 8);
  assert.equal(count(f.db, "SELECT count(*) n FROM messages"), 0); assert.equal(count(f.db, "SELECT count(*) n FROM mailbox_visibility"), 0);
  assert.equal(count(f.db, "SELECT count(*) n FROM mailbox_pruned"), 600, "replay still gets a tombstone for every pruned position");
  assert.equal(count(f.db, "SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'lorem'"), 0, "the full-text index went with the messages");
});

test("a batch that runs over the transaction budget shrinks the next one, down to a single message, and the pass still finishes", (t) => {
  const f = fixture(t);
  seedMail(f.node, 20);
  let now = 0;
  const r = pruneBatched(f.store, 30, { batchRows: 500, pauseMs: 0, txBudgetMs: 100, txClock: () => (now += 1000) }); // every transaction "takes" 1000 ms
  // 8 messages in 1000 ms is 125 ms a message: nothing larger than one message fits 100 ms.
  assert.equal(r.messages, 20); assert.equal(r.batch_rows, 1); assert.ok(r.shrunk >= 1, JSON.stringify(r));
  assert.equal(r.batches, 1 + 12, "8 in the probe, then one message per transaction");
  assert.equal(r.max_tx_ms, 1000);
});

test("pruneBatched keeps its 150 ms busy wait: behind another writer it returns busy within about one wait and deletes nothing", (t) => {
  const f = seeded(t);
  const holder = new DatabaseSync(join(f.home, "mbx.db"));
  t.after(() => { try { holder.exec("ROLLBACK"); } catch { /* done */ } holder.close(); });
  const calMs = calibrate(f.home);
  holder.exec("BEGIN IMMEDIATE");
  const t0 = performance.now(); const r = pruneBatched(f.store, 30), ms = performance.now() - t0;
  assert.equal(r.busy, true); assert.equal(r.messages, 0);
  // One busy wait plus the eligibility peek and the index count, floored at 1000 ms so a low calibration sample on a loaded
  // runner passes (T818, as housekeeping B1); a pass waiting like the old 5 s default still fails.
  const bound = Math.max(2 * calMs + 200, 1000);
  assert.ok(ms < bound, `busy pass took ${ms.toFixed(0)} ms, calibrated wait ${calMs.toFixed(0)} ms, bound ${bound.toFixed(0)} ms`);
  assert.equal(count(f.db, "SELECT count(*) n FROM messages"), 50_000);
});

// ---- the daemon survives a busy store ----

function approvedPeer(node: MbxNode) {
  node.store.db.prepare("INSERT INTO peers (host,pubkey,addr,state,created_at) VALUES ('beta','pk','127.0.0.1:1','approved',?)").run(new Date().toISOString());
}
const emptyPolicies = async () => new Response(JSON.stringify({ items: [], more: false }), { status: 200, headers: { "content-type": "application/json" } });

test("pullPolicies on a busy store rejects with SQLITE_BUSY (the crash path); the daemon's guard turns that into a skipped tick, and the next tick works", async (t) => {
  const f = fixture(t); approvedPeer(f.node);
  f.store.setBusyTimeout(50);
  const realFetch = globalThis.fetch; globalThis.fetch = emptyPolicies as typeof fetch; t.after(() => { globalThis.fetch = realFetch; });
  const holder = new DatabaseSync(join(f.home, "mbx.db"));
  t.after(() => { try { holder.exec("ROLLBACK"); } catch { /* done */ } holder.close(); });
  holder.exec("BEGIN IMMEDIATE");
  await assert.rejects(pullPolicies(f.node), (e: unknown) => isStoreBusy(e), "unguarded, a busy store escapes pullPolicies: this is what killed the daemon at 17:36:16 PT");
  resetBusySkips(); const lines: string[] = [];
  const guarded = tolerateBusy("policy pull", pullPolicies, line => lines.push(line));
  await guarded(f.node);
  await guarded(f.node);
  assert.deepEqual(busySkipCounts(), { "policy pull": 2 });
  assert.equal(lines.length, 1, "logged once, not every minute"); assert.match(lines[0], /policy pull: the store is busy, skipped this tick/);
  holder.exec("ROLLBACK");
  await guarded(f.node);
  assert.deepEqual(busySkipCounts(), { "policy pull": 2 }, "nothing skipped once the store is free");
  assert.equal(f.store.get("policy-sync:beta") !== undefined, true, "the retried tick did its work");
  resetBusySkips();
});

test("tolerateBusy: sync and async busy errors are skipped; every other error behaves as before; a skip is logged once per 5 minutes", async () => {
  const busy = () => Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
  resetBusySkips(); const lines: string[] = [];
  const w = (l: string) => lines.push(l);
  assert.equal(tolerateBusy("sync", () => { throw busy(); }, w)(), undefined);
  await tolerateBusy("async", async () => { throw busy(); }, w)();
  await tolerateBusy("returned", () => Promise.reject(busy()), w)();
  assert.deepEqual(busySkipCounts(), { sync: 1, async: 1, returned: 1 });
  assert.throws(() => tolerateBusy("other", () => { throw new Error("boom"); }, w)(), /boom/);
  await assert.rejects(tolerateBusy("other", async () => { throw new Error("boom"); }, w)() as Promise<void>, /boom/);
  assert.equal(await tolerateBusy("ok", async () => 42, w)(), undefined);
  resetBusySkips(); const out: string[] = [];
  assert.equal(noteBusySkip("x", l => out.push(l), 1_000), 1); noteBusySkip("x", l => out.push(l), 100_000); noteBusySkip("x", l => out.push(l), 400_000);
  assert.equal(out.length, 2, "first skip, then nothing for 5 minutes"); assert.match(out[1], /\(3 skipped so far\)/);
  resetBusySkips();
});

test("the daemon's last line of defence: a busy store escaping any background task is logged and survived; any other fatal error still exits 1", () => {
  const module = pathToFileURL(join(import.meta.dirname, "..", "src/logs.ts")).href;
  const run = (body: string) => spawnSync(process.execPath, ["--input-type=module", "-e", `import {timestampDaemonOutput} from ${JSON.stringify(module)}; timestampDaemonOutput();
    ${body}`], { encoding: "utf8", timeout: 10_000 });
  const busy = `Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 })`;
  const rejected = run(`void Promise.reject(${busy}); setTimeout(() => { console.log("alive"); process.exit(0); }, 300);`);
  assert.equal(rejected.status, 0, rejected.stderr); assert.match(rejected.stdout, /alive/); assert.match(rejected.stderr, /found the store busy.*skipped/);
  const thrown = run(`setTimeout(() => { throw ${busy}; }, 10); setTimeout(() => { console.log("alive"); process.exit(0); }, 300);`);
  assert.equal(thrown.status, 0, thrown.stderr); assert.match(thrown.stdout, /alive/);
  const fatal = run(`void Promise.reject(new Error("boom")); setTimeout(() => { console.log("alive"); process.exit(0); }, 300);`);
  assert.equal(fatal.status, 1); assert.doesNotMatch(fatal.stdout, /alive/); assert.match(fatal.stderr, /boom/);
  // logs.ts is loaded alone and cannot import store.ts, so its busy test is a copy: keep the two the same.
  const withErrcode = (errcode: number) => Object.assign(new Error("x"), { errcode });
  for (const e of [withErrcode(5), withErrcode(6), withErrcode(261), withErrcode(517), { code: "SQLITE_BUSY" }, { code: "SQLITE_LOCKED" }, new Error("boom"), { errcode: 1 }, { errcode: 10 }, null, undefined, "locked"])
    assert.equal(isBusyError(e), isStoreBusy(e), JSON.stringify(e));
});

// ---- agentmbx maintenance --budget-ms ----

test("agentmbx maintenance accepts --budget-ms (0..600000), bounds the retention pass with it, and says so in its help", (t) => {
  const f = fixture(t);
  seedMail(f.node, 60);
  f.node.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args], { encoding: "utf8", timeout: 60_000, env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1" } });
  const cfg = run("retention", "set", "30"); assert.equal(cfg.status, 0, cfg.stderr);
  const ok = run("maintenance", "--budget-ms", "5000", "--json");
  assert.equal(ok.status, 0, ok.stderr);
  const j = JSON.parse(ok.stdout);
  assert.equal(j.retention.messages, 60); assert.equal(j.retention.more, false); assert.equal(j.retention.max_tx_ms >= 0, true);
  assert.deepEqual(j.after.indexes_missing, [], "the pass built the visibility index too");
  assert.match(run("maintenance", "--budget-ms", "0").stdout, /retention 30 d/, "0 is allowed: a pass with no time still reports");
  for (const bad of ["abc", "-1", "600001", "1.5", "1e3", ""]) {
    const r = run("maintenance", "--budget-ms=" + bad);
    assert.notEqual(r.status, 0, "--budget-ms " + bad); assert.match(r.stderr, /--budget-ms must be 0\.\.600000/);
  }
  assert.match(run("maintenance", "--help").stdout, /--budget-ms <ms>/);
});


// ---- PR #426 review follow-ups ----

test("a small budget stops the retention pass early, reports more, and the next pass finishes the rest", (t) => {
  const f = fixture(t);
  seedMail(f.node, 300);
  let now = 0;
  const clock = () => (now += 10); // every clock read moves the pass 10 ms closer to its budget
  const first = pruneBatched(f.store, 30, { budgetMs: 35, pauseMs: 0, clock });
  assert.equal(first.more, true, "the small budget stopped the pass: " + JSON.stringify(first));
  assert.ok(first.messages > 0 && first.messages < 300, "it made some progress but not all: " + JSON.stringify(first));
  assert.equal(count(f.db, "SELECT count(*) n FROM messages"), 300 - first.messages);
  const zero = pruneBatched(f.store, 30, { budgetMs: 0, pauseMs: 0 });
  assert.equal(zero.messages, 0, "a budget of 0 deletes nothing"); assert.equal(zero.more, true);
  let rest = 0;
  for (let i = 0; i < 20; i++) { const r = pruneBatched(f.store, 30, { pauseMs: 0 }); rest += r.messages; if (!r.more) break; }
  assert.equal(first.messages + rest, 300, "later passes finish what the small budget left");
  assert.equal(count(f.db, "SELECT count(*) n FROM messages"), 0);
});

test("max_tx_ms covers the whole write transaction, including COMMIT and the index build", (t) => {
  const f = fixture(t);
  seedMail(f.node, 100);
  assert.equal(hasIndex(f.db, VISIBILITY_INDEX), false);
  const holds = trackTx(f.store);
  // A fake transaction clock that jumps 1000 ms on every read: each outside measurement (two reads) is exactly 1000 ms.
  // T1003: the pass budget runs on a clock that never moves, so a host burst cannot end the pass early (36 !== 100).
  let tick = 0;
  const r = pruneBatched(f.store, 30, { pauseMs: 0, clock: () => 0, txClock: () => (tick += 1000) });
  assert.equal(r.messages, 100);
  assert.ok(holds.length >= 2, "the index build and at least one delete are write transactions");
  assert.equal(r.max_tx_ms, 1000, JSON.stringify(r));
  // With nothing to delete, max_tx_ms stays 0. The pass still opens one write transaction that finds no eligible mail
  // and deletes nothing; on a loaded runner that empty transaction can take 0.5 ms or more and round to 1 ms (seen once
  // in 20 plain runs on the Mac mini, 1 !== 0). So this part times transactions with a clock that reads 0, which makes
  // the check independent of runner speed, and counts the write transactions instead.
  const quiet = fixture(t);
  const quietHolds = trackTx(quiet.store);
  const q = pruneBatched(quiet.store, 30, { txClock: () => 0 });
  assert.equal(q.messages, 0); assert.equal(q.max_tx_ms, 0);
  assert.equal(quietHolds.length, 1, "only the empty delete transaction: no index build and no audit row when there is nothing to delete");
  // The index build is the first write transaction; its two clock reads are 5000 ms apart, every later read moves 1 ms,
  // so max_tx_ms can only reach 5000 if the index build was measured.
  const g = fixture(t);
  seedMail(g.node, 5);
  let reads = 0, budgetReads = 0;
  const only = pruneBatched(g.store, 30, { pauseMs: 0, budgetMs: 10, clock: () => (++budgetReads <= 2 ? 0 : 100),
    txClock: () => (++reads <= 2 ? reads * 5000 : 10_000 + reads) });
  assert.equal(hasIndex(g.db, VISIBILITY_INDEX), true);
  assert.equal(only.max_tx_ms, 5000, "the index build transaction is included: " + JSON.stringify(only));
});

test("agentmbx maintenance shares one --budget-ms deadline between housekeeping and retention", (t) => {
  // Deterministic by construction: MBX_TEST_MAINT_BATCH_MS (honoured only under AGENTMBX_DEV=1) puts the maintenance
  // budget clocks on one virtual clock that advances 50 ms per housekeeping delete batch, whatever the runner's speed.
  // Default batches are 2000 rows, so 10,000 old audit rows are 5 batches = 250 virtual ms, past the 200 ms budget:
  // batch 4 ends at 200 ms and the check before batch 5 stops housekeeping with rows left. Before this hook the test
  // seeded 300,000 rows and hoped 200 ms of real time was not enough; a fast GitHub runner trimmed them all in 204 ms
  // (main push CI 48713803034, release run 48719369935).
  const f = fixture(t);
  seedMail(f.node, 200);
  const older = new Date(Date.now() - 60 * DAY).toISOString();
  f.node.store.tx(() => { const a = f.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,'test.event',NULL)"); for (let i = 0; i < 10_000; i++) a.run(older); });
  f.node.close();
  const run = (env: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args], { encoding: "utf8", timeout: 120_000, env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1", ...env } });
  const auditLeft = () => { const db = new DatabaseSync(join(f.home, "mbx.db")); try { return count(db as unknown as Store["db"], "SELECT count(*) n FROM audit WHERE event = 'test.event'"); } finally { db.close(); } };
  const mailLeft = () => { const db = new DatabaseSync(join(f.home, "mbx.db")); try { return count(db as unknown as Store["db"], "SELECT count(*) n FROM messages"); } finally { db.close(); } };
  assert.equal(run({}, "retention", "set", "30").status, 0);
  const r = run({ MBX_TEST_MAINT_BATCH_MS: "50" }, "maintenance", "--budget-ms", "200", "--json");
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.housekeeping.audit.deleted, 8000, "four 2000-row batches, then the virtual clock reached the budget: " + JSON.stringify(j.housekeeping));
  assert.equal(j.housekeeping.more, true, "housekeeping stopped at the budget with rows left: " + JSON.stringify(j.housekeeping));
  assert.equal(j.housekeeping.elapsed_ms, 200);
  assert.equal(j.retention.messages, 0, "retention got only what was left of the shared budget, which was nothing: " + JSON.stringify(j.retention));
  assert.equal(j.retention.more, true);
  assert.equal(auditLeft(), 2000); assert.equal(mailLeft(), 200);

  // The other side of the same deadline: when housekeeping finishes early, retention gets what is left, not a fresh budget.
  // Each maintenance run is its own process, so the virtual clock starts again at 0. The last 2000 audit rows are one
  // batch (+50 ms), so housekeeping ends at 50 virtual ms and 100 ms of a 150 ms budget is left. Retention starts at 8 rows a batch and doubles: 8 + 16 = 24 messages in two batches (+100 ms), and the check
  // before the third batch sees the shared deadline reached. A retention pass given a fresh 150 ms would prune all 200.
  const r2 = run({ MBX_TEST_MAINT_BATCH_MS: "50" }, "maintenance", "--budget-ms", "150", "--json");
  assert.equal(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.housekeeping.more, false, "housekeeping finished: " + JSON.stringify(j2.housekeeping));
  assert.equal(j2.housekeeping.audit.deleted, 2000);
  assert.equal(auditLeft(), 0);
  // Not an exact message count: retention's batch size adapts to how long each real transaction takes, so under load it
  // can differ. The virtual time retention spent is exact either way: 100 ms when it got the remainder, 150 ms if it
  // were given a fresh budget.
  assert.equal(j2.retention.elapsed_ms, 100, "retention ran on the 100 ms left of the shared deadline: " + JSON.stringify(j2.retention));
  assert.ok(j2.retention.messages > 0 && j2.retention.messages < 200, "retention made progress but did not finish: " + JSON.stringify(j2.retention));
  assert.equal(j2.retention.more, true, "retention stopped at the shared deadline: " + JSON.stringify(j2.retention));
  assert.equal(mailLeft(), 200 - j2.retention.messages);
});

test("the maintenance batch-time test hook is ignored unless AGENTMBX_DEV is exactly 1", (t) => {
  const f = fixture(t);
  const older = new Date(Date.now() - 60 * DAY).toISOString();
  const seedAudit = () => { const db = new DatabaseSync(join(f.home, "mbx.db")); try { const a = db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,'test.event',NULL)"); db.exec("BEGIN"); for (let i = 0; i < 10_000; i++) a.run(older); db.exec("COMMIT"); } finally { db.close(); } };
  f.node.close();
  // Without AGENTMBX_DEV=1 a batch "taking" 100 s of virtual time would stop housekeeping after its first batch.
  // A truthy value other than "1" (here "true") does not turn the hook on either, as in src/setup.ts and src/claude-plugin.ts.
  for (const dev of ["", "true"]) {
    seedAudit();
    const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "maintenance", "--budget-ms", "5000", "--json"], { encoding: "utf8", timeout: 120_000,
      env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: dev, MBX_TEST_MAINT_BATCH_MS: "100000" } });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.housekeeping.audit.deleted, 10_000, "the hook was ignored with AGENTMBX_DEV=" + JSON.stringify(dev) + ", so the real clock applied: " + JSON.stringify(j.housekeeping));
    assert.equal(j.housekeeping.more, false);
    assert.ok(j.housekeeping.elapsed_ms < 5000, JSON.stringify(j.housekeeping));
  }
});

test("the daemon's busy-store last line of defence logs the origin and the stack frames, but not the error message", () => {
  const module = pathToFileURL(join(import.meta.dirname, "..", "src/logs.ts")).href;
  const run = (body: string) => spawnSync(process.execPath, ["--input-type=module", "-e", `import {timestampDaemonOutput} from ${JSON.stringify(module)}; timestampDaemonOutput();
    ${body}`], { encoding: "utf8", timeout: 10_000 });
  const busy = `Object.assign(new Error("database is locked: secret-parameter-value"), { code: "ERR_SQLITE_ERROR", errcode: 5 })`;
  const rejected = run(`async function policyPullTask() { throw ${busy}; } void policyPullTask(); setTimeout(() => process.exit(0), 300);`);
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.match(rejected.stderr, /found the store busy.*skipped.*origin: unhandledRejection/);
  assert.match(rejected.stderr, /\n[^\n]*\bat .*policyPullTask/, "the stack names the task: " + rejected.stderr);
  assert.doesNotMatch(rejected.stderr, /secret-parameter-value/, "the error message is not logged");
  const thrown = run(`function maintainTask() { throw ${busy}; } setTimeout(maintainTask, 10); setTimeout(() => process.exit(0), 300);`);
  assert.equal(thrown.status, 0, thrown.stderr);
  assert.match(thrown.stderr, /origin: uncaughtException/);
  assert.match(thrown.stderr, /\n[^\n]*\bat .*maintainTask/);
});
