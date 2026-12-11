#!/usr/bin/env node
// Measure how long retention pruning holds the store's write lock, on a synthetic store. Never opens a configured or
// user MBX_HOME: it creates its own temporary stores under $TMPDIR (agentmbx-measure-prune-*), seeds them with generated
// rows, and deletes them afterwards, including when the run is interrupted with Ctrl-C or SIGTERM.
//
//   node scripts/measure-prune-lock.mjs [--messages 50000] [--history 150000] [--budget-ms 60000] [--skip-legacy] [--json]
//
// For each mode it reports the wall time of one pruneBatched pass, the number of write transactions, and the longest,
// p50 and p99 write-transaction times measured from the outside (BEGIN IMMEDIATE through COMMIT):
//   legacy    what 0.5.61 did: no index on mailbox_visibility(message_id), fixed 500-message batches (replayed here with
//             the same DELETE statements, since pruneBatched now adapts its batch size)
//   adaptive  pruneBatched with the index missing (ensureIndex: false): the adaptive batch size alone
//   indexed   pruneBatched as it runs now: it builds the index first, then adapts the batch size
// --history adds that many recent messages that are never pruned, so the foreign-key scan of the legacy path has a
// realistically large visibility table to walk. --skip-legacy leaves out the slow legacy replay.
// While each prune runs, a child process acts as a hook-like writer: every 25 ms it tries BEGIN IMMEDIATE with a
// 150 ms busy timeout, and reports how often it failed and how long it waited.
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.ts";
import { pruneBatched } from "../src/retention.ts";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i >= 0 ? Number(args[i + 1]) : dflt; };
const messages = opt("messages", 50_000), history = opt("history", 150_000), budgetMs = opt("budget-ms", 60_000);
const DAY = 86_400_000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (args[0] === "--contend") {
  const db = new DatabaseSync(join(args[1], "mbx.db")); db.exec("PRAGMA busy_timeout=150");
  // The parent says "stop" with a file: while this loop blocks in Atomics.wait and SQLite's busy wait, a forked child's
  // IPC channel is not read reliably, so a stop message from the parent can sit unread forever.
  const waits = []; let failed = 0;
  const stopFile = join(args[1], "contender-stop");
  process.send?.("ready");
  // Also stop if the parent goes away (its IPC channel closes) or the store directory is gone.
  let orphaned = false;
  process.on("disconnect", () => { orphaned = true; });
  while (!existsSync(stopFile) && !orphaned && existsSync(args[1])) {
    const t0 = performance.now();
    try { db.exec("BEGIN IMMEDIATE"); db.exec("COMMIT"); } catch { failed++; }
    waits.push(performance.now() - t0); sleep(25);
  }
  waits.sort((a, b) => a - b);
  const q = (p) => waits.length ? Math.round(waits[Math.min(waits.length - 1, Math.floor(waits.length * p))]) : 0;
  db.close();
  // Wait for the report to leave before exiting: process.exit() can drop an IPC message still being written.
  if (!process.send) process.exit(0);
  // Stop here until the report has left and the callback exits. Without this wait the child fell through into the
  // measurement below, seeded a second synthetic store of its own and forked contenders of its own.
  await new Promise(() => { process.send({ attempts: waits.length, failed_150ms: failed, p50_wait_ms: q(0.5), p99_wait_ms: q(0.99), max_wait_ms: q(1) }, () => process.exit(0)); });
}

const n = (db, sql) => Number(db.prepare(sql).get().n);
const old = new Date(Date.now() - 40 * DAY).toISOString(), recent = new Date().toISOString();
function seed(home) {
  const s = new Store(home, { allowIdentityMigration: true }), db = s.db;
  s.tx(() => {
    const m = db.prepare("INSERT INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at) VALUES (?,?,?,?,NULL,'message',?,?,'{}','local','local',NULL,?)");
    const d = db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,'acked',?,NULL)");
    for (let i = 0; i < messages; i++) {
      const id = "m" + String(i).padStart(7, "0");
      m.run(id, old, "sender", "t" + (i % 500), "subject " + i, "synthetic body number " + i + " lorem ipsum dolor sit amet", old);
      d.run(id, "alice", old); d.run(id, "bob", old); // the insert trigger adds two mailbox_visibility rows
    }
    const u = db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,'delivered',?,NULL)");
    for (let i = 0; i < history; i++) {
      const id = "h" + String(i).padStart(7, "0");
      m.run(id, recent, "sender", "h" + (i % 500), "history " + i, "synthetic history body " + i, recent);
      u.run(id, "carol", recent); // unacked and recent: never eligible, but every legacy delete still scans its visibility row
    }
  });
  db.exec("DROP INDEX IF EXISTS mailbox_visibility_message"); // a store as 0.5.61 left it
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const counts = { messages: n(db, "SELECT count(*) n FROM messages"), visibility: n(db, "SELECT count(*) n FROM mailbox_visibility") };
  s.close();
  return counts;
}
const stats = (holds) => {
  const h = [...holds].sort((a, b) => a - b);
  const q = (p) => h.length ? Math.round(h[Math.min(h.length - 1, Math.floor(h.length * p))]) : 0;
  return { write_tx: h.length, max_tx_ms: q(1), p50_tx_ms: q(0.5), p99_tx_ms: q(0.99), over_150ms: h.filter(x => x > 150).length };
};

/** The 0.5.61 prune: 500 messages per transaction, until nothing eligible is left or the budget runs out. */
function legacyPrune(s, cutoff, holds) {
  const db = s.db, ELIGIBLE = "m.received_at < :cutoff"
    + " AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id AND (d.state<>'acked' OR d.updated_at >= :cutoff))"
    + " AND NOT (EXISTS (SELECT 1 FROM outbox o WHERE o.msg_id=m.id) OR EXISTS (SELECT 1 FROM relay_sent s WHERE s.msg_id=m.id AND s.state IN ('relay-accepted','repush')))";
  let pruned = 0, more = false; const t0 = performance.now();
  for (;;) {
    if (performance.now() - t0 >= budgetMs) { more = true; break; }
    const a = performance.now();
    const got = s.tx(() => {
      const at = new Date().toISOString();
      db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_ids (id TEXT PRIMARY KEY); DELETE FROM temp.prune_ids");
      const g = Number(db.prepare("INSERT INTO prune_ids (id) SELECT m.id FROM messages m WHERE " + ELIGIBLE + " ORDER BY m.received_at LIMIT :limit").run({ cutoff, limit: 500 }).changes);
      if (g) {
        const ids = "(SELECT id FROM temp.prune_ids)";
        db.prepare("INSERT OR REPLACE INTO pruned_ids (id, pruned_at) SELECT id, ? FROM " + ids).run(at);
        db.prepare("INSERT OR IGNORE INTO mailbox_pruned (mailbox,seq,message_id,pruned_at) SELECT mailbox,seq,message_id,? FROM mailbox_visibility WHERE message_id IN " + ids).run(at);
        db.exec("DELETE FROM mailbox_visibility WHERE message_id IN " + ids + "; DELETE FROM deliveries WHERE msg_id IN " + ids + ";"
          + " INSERT INTO messages_fts(messages_fts,rowid,subject,body) SELECT 'delete',rowid,subject,body FROM messages WHERE id IN " + ids + ";"
          + " DELETE FROM messages WHERE id IN " + ids);
      }
      db.exec("DROP TABLE temp.prune_ids");
      return g;
    });
    holds.push(performance.now() - a);
    pruned += got;
    if (got < 500) break;
  }
  return { messages: pruned, more, wall_ms: Math.round(performance.now() - t0) };
}

const contenders = new Set(); // live contender children, so an interrupted run can stop them too
async function contend(home, run) {
  const child = fork(fileURLToPath(import.meta.url), ["--contend", home], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  contenders.add(child);
  child.once("exit", () => contenders.delete(child));
  await new Promise((ok) => child.once("message", ok));
  const result = run();
  const report = await new Promise((ok) => { child.once("message", ok); writeFileSync(join(home, "contender-stop"), ""); });
  // The child stops on the stop file; SIGTERM afterwards makes sure no contender outlives its measurement.
  const exited = child.exitCode !== null ? Promise.resolve() : new Promise((ok) => child.once("exit", ok));
  const killer = setTimeout(() => child.kill("SIGTERM"), 5000);
  await exited; clearTimeout(killer);
  return { result, contender: report };
}

// Temp dirs live under $TMPDIR as agentmbx-measure-prune-*. The finally block below removes this run's dir, and so do the
// exit and signal handlers, so an interrupted run (Ctrl-C, SIGTERM) does not leave one behind. A run killed with SIGKILL
// cannot clean up; the next run removes leftovers older than an hour that no live process owns.
const PREFIX = "agentmbx-measure-prune-";
const ownerFile = (dir) => join(dir, ".owner-pid");
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } }
function removeStaleLeftovers() {
  let names = [];
  try { names = readdirSync(tmpdir()); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      if (Date.now() - statSync(dir).mtimeMs < 3_600_000) continue;
      let pid = 0;
      try { pid = Number(readFileSync(ownerFile(dir), "utf8").trim()); } catch { /* no owner recorded */ }
      if (pid > 0 && alive(pid)) continue;
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* another run may have removed it */ }
  }
}
const root = mkdtempSync(join(tmpdir(), PREFIX));
writeFileSync(ownerFile(root), String(process.pid));
const cleanup = () => { try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ } };
process.on("exit", cleanup);
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => {
  for (const c of contenders) { try { c.kill("SIGTERM"); } catch { /* already gone */ } }
  cleanup(); process.exit(code);
});
removeStaleLeftovers();
const out = { synthetic: true, node: process.version, platform: process.platform, arch: process.arch, seeded_messages: messages, seeded_history_messages: history, modes: {} };
try {
  const modes = [...(args.includes("--skip-legacy") ? [] : ["legacy"]), "adaptive", "indexed"];
  for (const mode of modes) {
    const home = join(root, mode); mkdirSync(home);
    out.seeded_rows = seed(home);
    const s = new Store(home);
    const holds = [], orig = s.tx.bind(s);
    s.tx = (fn) => { const t0 = performance.now(); try { return orig(fn); } finally { holds.push(performance.now() - t0); } };
    const cutoff = new Date(Date.now() - 30 * DAY).toISOString();
    const { result, contender } = await contend(home, () => {
      if (mode === "legacy") return legacyPrune(s, cutoff, holds);
      const t0 = performance.now();
      const r = pruneBatched(s, 30, { budgetMs, ...(mode === "adaptive" ? { ensureIndex: false } : {}) });
      return { messages: r.messages, more: r.more, batches: r.batches, reported_max_tx_ms: r.max_tx_ms, wall_ms: Math.round(performance.now() - t0) };
    });
    const index = s.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='mailbox_visibility_message'").get() !== undefined;
    out.modes[mode] = { ...result, ...stats(holds), index_present_after: index, messages_left: n(s.db, "SELECT count(*) n FROM messages"), hook_like_writer: contender };
    s.close();
  }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }

if (args.includes("--json")) console.log(JSON.stringify(out, null, 2));
else {
  console.log("synthetic store: " + out.seeded_rows.messages + " messages, " + out.seeded_rows.visibility + " visibility rows; node " + out.node + " " + out.platform + "-" + out.arch);
  for (const [mode, m] of Object.entries(out.modes)) {
    const c = m.hook_like_writer;
    console.log(mode.padEnd(9) + " pruned " + m.messages + (m.more ? " (budget ran out)" : "") + ", wall " + m.wall_ms + " ms, write tx " + m.write_tx
      + ", max " + m.max_tx_ms + " ms, p50 " + m.p50_tx_ms + " ms, p99 " + m.p99_tx_ms + " ms, over 150 ms: " + m.over_150ms + ", index after: " + m.index_present_after
      + "; hook-like writer: " + c.failed_150ms + "/" + c.attempts + " failed, wait p50 " + c.p50_wait_ms + " ms, p99 " + c.p99_wait_ms + " ms, max " + c.max_wait_ms + " ms");
  }
}
