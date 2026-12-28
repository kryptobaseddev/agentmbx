// TBD-SEND: a send survives a write lock held longer than SQLite's busy timeout, gives up with a distinct STORE_BUSY exit
// past its deadline, and a retried send with the same idempotency key is never stored twice.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { MbxNode } from "../src/node.ts";
import { Store, StoreBusyError, withBusyRetry } from "../src/store.ts";
import { sendMessage } from "../src/core.ts";
import { createHash } from "node:crypto";

const CLI = resolve("bin/agentmbx.js");

function setup(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t774-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  { const n0 = new MbxNode(home, { host: "alpha" }); n0.registerAgent("drum", { cli: "cli" }); n0.close(); }
  return home;
}

/** Another process takes the store's write lock (BEGIN IMMEDIATE) and keeps it for holdMs. Resolves once it holds the lock. */
async function holdWriteLock(home: string, holdMs: number): Promise<{ child: ChildProcess; done: Promise<void> }> {
  const script = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);"
    + " db.exec('BEGIN IMMEDIATE'); process.stdout.write('locked\\n');"
    + " setTimeout(() => { db.exec('COMMIT'); db.close(); }, Number(process.argv[2]));";
  const child = spawn(process.execPath, ["-e", script, join(home, "mbx.db"), String(holdMs)], { stdio: ["ignore", "pipe", "inherit"] });
  const done = new Promise<void>((ok) => child.on("exit", () => ok()));
  await new Promise<void>((ok, fail) => {
    child.stdout!.on("data", (d: Buffer) => { if (d.toString().includes("locked")) ok(); });
    child.on("exit", (code) => fail(new Error("lock holder exited early: " + code)));
  });
  return { child, done };
}

const sendArgs = (body: string, key?: string) => ["send", "--as", "cleo-watcher", "--to", "drum", "--subject", "worker report", "-m", body,
  ...(key ? ["--idempotency-key", key] : []), "--json"];
const env = (home: string, extra: Record<string, string> = {}) =>
  ({ ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1", ...extra });
const runSend = (home: string, body: string, key?: string, extra: Record<string, string> = {}) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...sendArgs(body, key)], { encoding: "utf8", env: env(home, extra), input: "" });
  return { ...r, ms: Date.now() - started };
};
/** The same send as a child process that runs while this test keeps its event loop free. */
const sendAsync = (home: string, body: string, key?: string, extra: Record<string, string> = {}) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((ok) => {
    const c = spawn(process.execPath, [CLI, ...sendArgs(body, key)], { env: env(home, extra), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; }); c.stderr.on("data", (d) => { stderr += d; });
    c.on("exit", (status) => ok({ status, stdout, stderr }));
  });
const count = (home: string, sql = "SELECT count(*) AS c FROM messages") => {
  const n = new MbxNode(home);
  try { return (n.store.db.prepare(sql).get() as { c: number }).c; } finally { n.close(); }
};
const busyJson = (stderr: string) => JSON.parse(stderr.split("\n").find((l) => l.startsWith('{"error"')) ?? "null") as
  { error: { code: string; retryable: boolean; exit: number; attempts: number } } | null;

test("TBD-SEND AC1 a send outlasts a write lock held longer than the 5 s busy timeout (the field 'database is locked')", async (t) => {
  const home = setup(t);
  const holder = await holdWriteLock(home, 7000); // default busy_timeout is 5000 ms: 0.5.59 failed here after ~5.2 s
  const r = await sendAsync(home, "one", "report-1");
  await holder.done;
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /database is locked|STORE_BUSY/);
  assert.equal((JSON.parse(r.stdout) as { id: string }).id.length, 26);
  assert.equal(count(home), 1);
});

test("TBD-SEND AC2 past the deadline the send exits 5 with a STORE_BUSY JSON error and stores nothing", async (t) => {
  const home = setup(t);
  const holder = await holdWriteLock(home, 6000);
  t.after(() => holder.child.kill());
  const r = runSend(home, "late", "report-2", { MBX_BUSY_TIMEOUT_MS: "300", MBX_BUSY_DEADLINE_MS: "1500" });
  assert.equal(r.status, 5, r.stderr);
  const err = busyJson(r.stderr);
  assert.ok(err, r.stderr);
  assert.deepEqual([err.error.code, err.error.retryable, err.error.exit], ["STORE_BUSY", true, 5]);
  assert.ok(err.error.attempts >= 2, "it retried before giving up");
  assert.ok(r.ms < 4500, "the overall deadline bounds SQLite's own wait too (took " + r.ms + " ms)");
  assert.equal(r.stdout, "", "nothing on stdout: no id was issued");
  holder.child.kill(); await holder.done;
  assert.equal(count(home), 0);
  // Without --json the refusal is one plain line with the same code.
  const holder2 = await holdWriteLock(home, 4000);
  t.after(() => holder2.child.kill());
  const plain = spawnSync(process.execPath, [CLI, ...sendArgs("late").filter((a) => a !== "--json")], { encoding: "utf8",
    env: env(home, { MBX_BUSY_TIMEOUT_MS: "200", MBX_BUSY_DEADLINE_MS: "800" }), input: "" });
  assert.equal(plain.status, 5);
  assert.match(plain.stderr, /^agentmbx: STORE_BUSY: the mailbox store stayed locked/m);
});

test("TBD-SEND AC3 a send retried with the same key after STORE_BUSY is stored exactly once", async (t) => {
  const home = setup(t);
  const holder = await holdWriteLock(home, 5000);
  t.after(() => holder.child.kill());
  const failed = runSend(home, "first try", "report-3", { MBX_BUSY_TIMEOUT_MS: "200", MBX_BUSY_DEADLINE_MS: "800" });
  assert.equal(failed.status, 5, failed.stderr);
  holder.child.kill(); await holder.done;
  const retried = runSend(home, "second try", "report-3");
  assert.equal(retried.status, 0, retried.stderr);
  const id = (JSON.parse(retried.stdout) as { id: string }).id;
  const again = runSend(home, "third try", "report-3");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual([(JSON.parse(again.stdout) as { id: string; duplicate: boolean }).id, (JSON.parse(again.stdout) as { duplicate: boolean }).duplicate], [id, true]);
  assert.equal(count(home), 1);
  assert.equal(count(home, "SELECT count(*) AS c FROM kv WHERE k='idem:cleo-watcher:report-3'"), 1);
});

test("TBD-SEND AC3 six concurrent retries with one key, all queued behind a held lock, store one message", async (t) => {
  const home = setup(t);
  const holder = await holdWriteLock(home, 1500);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => sendAsync(home, "copy " + i, "report-4")));
  await holder.done;
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  const ids = new Set(results.map((r) => (JSON.parse(r.stdout) as { id: string }).id));
  assert.equal(ids.size, 1, "every caller got the one original id");
  assert.equal(results.filter((r) => (JSON.parse(r.stdout) as { duplicate?: boolean }).duplicate).length, 5);
  assert.equal(count(home), 1);
});

test("TBD-SEND AC4 the message and its idempotency key commit in one transaction", (t) => {
  const home = setup(t);
  const n = new MbxNode(home);
  t.after(() => n.close());
  const messages = () => (n.store.db.prepare("SELECT count(*) AS c FROM messages").get() as { c: number }).c;
  const draft = { from: "drum", to: ["drum"], subject: "s", body: "b", kind: "message" as const, refs: [] };
  // A failure after node.send returns, inside the caller's transaction, takes the message AND the key back.
  assert.throws(() => n.store.tx(() => { n.send(draft, undefined, undefined, undefined, undefined, { key: "k1" }); throw new Error("crash after send"); }), /crash after send/);
  assert.equal(messages(), 0);
  assert.equal(n.store.get("idem:drum:k1"), undefined);
  // A failure writing the key aborts the message insert with it (the key write is inside the message's transaction).
  n.store.db.exec("CREATE TEMP TRIGGER fail_idem BEFORE INSERT ON kv WHEN NEW.k LIKE 'idem:%' BEGIN SELECT RAISE(ABORT, 'simulated key write failure'); END;");
  assert.throws(() => n.send(draft, undefined, undefined, undefined, undefined, { key: "k2" }), /simulated key write failure/);
  assert.equal(messages(), 0, "no message without its key");
  n.store.db.exec("DROP TRIGGER fail_idem");
  // Committed together; the same key again is refused with the original id.
  const sent = n.send(draft, undefined, undefined, undefined, undefined, { key: "k3" });
  assert.equal(n.store.get("idem:drum:k3"), sent.envelope.id);
  assert.throws(() => n.send(draft, undefined, undefined, undefined, undefined, { key: "k3" }), (e: unknown) =>
    (e as { code?: string; id?: string }).code === "IDEMPOTENT_DUPLICATE" && (e as { id?: string }).id === sent.envelope.id);
  assert.equal(messages(), 1);
});

test("TBD-SEND withBusyRetry: jittered exponential backoff, only for busy errors, bounded by the deadline", () => {
  const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  let clock = 0;
  const waits: number[] = [];
  const opts = { deadlineMs: 1000, baseDelayMs: 40, maxDelayMs: 200, now: () => clock, sleep: (ms: number) => { waits.push(ms); clock += ms; }, random: () => 0.5 };
  let calls = 0;
  assert.equal(withBusyRetry(() => { if (++calls < 4) throw busy(); return "ok"; }, opts), "ok");
  assert.deepEqual(waits, [30, 60, 120], "ceiling doubles; each wait is in [ceiling/2, ceiling]");
  calls = 0;
  assert.throws(() => withBusyRetry(() => { calls++; throw new Error("not busy"); }, opts), /not busy/);
  assert.equal(calls, 1, "other errors are not retried");
  clock = 0; waits.length = 0;
  assert.throws(() => withBusyRetry(() => { clock += 100; throw busy(); }, opts), (e: unknown) =>
    e instanceof StoreBusyError && e.code === "STORE_BUSY" && e.retryable && e.attempts > 1 && clock <= 1000);
  for (const w of waits) assert.ok(w <= 200, "no wait over maxDelayMs");
});

test("T938 withBusyRetry sliceMs keeps the deadline on the clock when SQLite's busy wait oversleeps its timeout", () => {
  const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  // A loaded host: SQLite's busy wait runs 60% past the busy_timeout it was given (it counts the sleeps it asked for).
  let clock = 0, timeout = 0;
  const store = { busyTimeout: () => timeout, setBusyTimeout: (ms: number) => { timeout = ms; } } as unknown as Store;
  const run = (sliceMs?: number) => {
    clock = 0;
    const timeouts: number[] = [];
    assert.throws(() => withBusyRetry(() => { timeouts.push(timeout); clock += timeout * 1.6; throw busy(); },
      { store, deadlineMs: 700, sliceMs, maxDelayMs: 50, now: () => clock, sleep: (ms) => { clock += ms; }, random: () => 0.5 }), StoreBusyError);
    return { ended: clock, timeouts };
  };
  assert.ok(run().ended > 1000, "unsliced, the one 700 ms wait ends past a 1 s caller deadline");
  const sliced = run(50);
  assert.ok(sliced.timeouts.every((ms) => ms <= 50), "no attempt waits longer than the slice");
  assert.ok(sliced.ended <= 700 + 50 * 0.6, `the busy answer comes within one slice's overrun of the budget (${sliced.ended} ms)`);
});

test("T939 AC1 withBusyRetry restores the busy_timeout in effect before the call, not the 5 s default", (t) => {
  const store = new Store(mkdtempSync(join(tmpdir(), "mbx-t939-")), { host: "alpha" });
  t.after(() => store.close());
  store.setBusyTimeout(1234); // what a daemon RPC sets from its caller's deadline
  let clock = 0, calls = 0;
  const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  assert.equal(withBusyRetry(() => { if (++calls < 3) throw busy(); return "ok"; },
    { store, deadlineMs: 1000, sliceMs: 50, now: () => clock, sleep: (ms) => { clock += ms; }, random: () => 0.5 }), "ok");
  assert.equal(store.busyTimeout(), 1234);
  assert.throws(() => withBusyRetry(() => { clock += 100; throw busy(); }, { store, deadlineMs: 300, now: () => clock, sleep: (ms) => { clock += ms; } }), StoreBusyError);
  assert.equal(store.busyTimeout(), 1234, "restored after giving up too");
});

test("T939 AC2 a duplicate send under an RPC deadline answers the original id or STORE_BUSY within the deadline", (t) => {
  const home = setup(t);
  const n = new MbxNode(home);
  t.after(() => n.close());
  const input = { as: "cleo-watcher", to: "drum", subject: "worker report", body: "one", idempotencyKey: "dup-1" };
  const first = sendMessage(n, input); // lease-free: it carries a receipt token, so a duplicate rotates it in a write
  assert.equal(first.duplicate, false);
  n.store.setBusyTimeout(900); // the RPC's deadline-based value
  // A fake clock: each busy attempt costs the busy_timeout SQLite was given, as if another writer held the store that long.
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const tx = n.store.tx.bind(n.store), waits: number[] = [];
  let failures = 2;
  n.store.tx = (<T>(fn: () => T): T => { const ms = n.store.busyTimeout(); waits.push(ms);
    if (failures-- > 0) { clock += ms; throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); } return tx(fn); }) as typeof n.store.tx;
  const dup = sendMessage(n, { ...input, busyDeadlineMs: 800 });
  assert.deepEqual([dup.duplicate, dup.id, typeof dup.receipt_token], [true, first.id, "string"]);
  assert.ok(waits.length === 3 && waits.every((ms) => ms <= 50), `each rotation attempt waits one slice, never 5 s: ${waits}`);
  assert.equal(n.store.busyTimeout(), 900, "the RPC's value is back afterwards");
  // Held past the deadline: STORE_BUSY (E_BUSY/none over RPC) within the deadline on the clock, and the rotation rolled back.
  const tokenKey = `receipt-token:${first.id}`, kept = n.store.get(tokenKey);
  assert.equal(kept, createHash("sha256").update(dup.receipt_token!).digest("hex"));
  failures = Infinity; waits.length = 0;
  const started = clock;
  assert.throws(() => sendMessage(n, { ...input, busyDeadlineMs: 300 }), (e: unknown) => (e as { code?: string; outcome?: string }).code === "STORE_BUSY"
    && (e as { outcome?: string }).outcome === undefined);
  assert.ok(clock - started <= 300, `answered within the deadline (${clock - started} ms on the clock)`);
  assert.ok(waits.length > 1 && waits.every((ms) => ms <= 50), `${waits}`);
  assert.equal(n.store.get(tokenKey), kept, "the last issued token still works");
  // A fresh send whose receipts cannot be read after its commit says so: never outcome none.
  n.store.tx = tx; failures = 0;
  const message = n.message.bind(n);
  n.message = (() => { clock += n.store.busyTimeout(); throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); }) as typeof n.message;
  try {
    assert.throws(() => sendMessage(n, { ...input, idempotencyKey: "dup-2", busyDeadlineMs: 200 }), (e: unknown) =>
      (e as { code?: string; outcome?: string; id?: string }).code === "STORE_BUSY" && (e as { outcome?: string }).outcome === "committed"
      && (e as { id?: string }).id === n.store.get("idem:cleo-watcher:dup-2"));
  } finally { n.message = message; }
});

test("TBD-SEND a write transaction held past MBX_SLOW_TX_MS is logged with its pid and command", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t774-slow-"));
  const before = process.env.MBX_SLOW_TX_MS;
  t.after(() => { if (before === undefined) delete process.env.MBX_SLOW_TX_MS; else process.env.MBX_SLOW_TX_MS = before; rmSync(home, { recursive: true, force: true }); });
  const store = new Store(home, { host: "alpha" });
  t.after(() => store.close());
  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    process.env.MBX_SLOW_TX_MS = "off";
    store.tx(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80); store.set("a", "1"); });
    assert.equal(existsSync(join(home, "slow-tx.log")), false, "off disables the log");
    // T829: a wide margin, so a slow runner's ordinary write (ubuntu-24.04-arm took >50 ms) never crosses the threshold.
    process.env.MBX_SLOW_TX_MS = "400";
    store.tx(() => { store.set("b", "1"); }); // fast: not logged
    store.readTx(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); }); // read snapshots hold no write lock
    const slowPass = () => store.tx(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); store.set("c", "1"); });
    slowPass();
  } finally { process.stderr.write = write; }
  const lines = readFileSync(join(home, "slow-tx.log"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const detail = JSON.parse(lines[0].slice(lines[0].indexOf(" ") + 1)) as { pid: number; held_ms: number; command: string; at?: string };
  assert.equal(detail.pid, process.pid);
  assert.match(detail.at ?? "", /^slowPass\b/, "T1060: the line names the function that held the lock");
  assert.ok(detail.held_ms >= 480, "held " + detail.held_ms + " ms");
  assert.equal(stderr.filter((l) => l.includes("[mbx] slow write transaction")).length, 1);
});

test("TBD-SEND the busy retry is for mail writes only: a provider hook under a held lock never enters it", async (t) => {
  // fix/prompt-hook-fail-fast owns the hook's own behaviour (read-only, fail open); this branch must not make it wait longer.
  const home = setup(t);
  const lock = await holdWriteLock(home, 15_000);
  t.after(() => { lock.child.kill(); });
  const started = Date.now();
  const r = spawnSync(process.execPath, [CLI, "hook", "prompt", "--cli", "claude"], { encoding: "utf8", input: "{}",
    env: env(home, { MBX_BUSY_TIMEOUT_MS: "300", MBX_BUSY_DEADLINE_MS: "30000" }) });
  const ms = Date.now() - started;
  assert.ok(ms < 8000, "hook returned in " + ms + " ms (a retried open would wait toward the 30 s deadline)");
  // a busy error still maps to the distinct exit code; the hook branch catches it before it gets here (fail open)
  assert.ok(r.status === 0 || r.status === 5, "exit " + r.status + ": " + r.stderr);
});
