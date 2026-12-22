// T968: no write transaction performs a process-evidence read, and a lease row that changes between the read and the transaction
// is refused (or re-read once, fresh, and then refused).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store.ts";
import { IdentityLeases, inspectLeaseProcess, inspectLeaseProcesses, _resetEvidenceCacheForTests, type LeaseHolder, type ProcessEvidence } from "../src/identity-leases.ts";
import { processEvidenceSpawns, psEvidenceTable, readLinuxProcess, readProcsFresh, _resetProcCache, procTable } from "../src/proc.ts";
import { writeLockSeams } from "../src/write-lock.ts";
import { MbxNode } from "../src/node.ts";

function guarded(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-write-lock-")), store = new Store(home), prior = writeLockSeams.guard;
  writeLockSeams.guard = true; writeLockSeams.violations.length = 0;
  t.after(() => { writeLockSeams.guard = prior; writeLockSeams.violations.length = 0; store.close(); rmSync(home, { recursive: true, force: true }); });
  return store;
}
const self = (): LeaseHolder => ({ pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-aaaa-aaaa-aaaa", cli: "test", sessionId: "s" });

test("under the write lock evidence entry points answer unknown without reading, the guard records each, and fails a read that gets through", (t) => {
  const store = guarded(t);
  _resetProcCache(); _resetEvidenceCacheForTests();
  const spawns = processEvidenceSpawns.count;
  store.tx(() => {
    assert.equal(psEvidenceTable(0), null);
    assert.deepEqual([...readProcsFresh([process.pid])], [[process.pid, null]]);
    assert.equal(procTable(0).size, 0);
    assert.deepEqual(inspectLeaseProcess(process.pid), { alive: null, start: null }, "a cold cache is unknown, not a read");
    store.tx(() => assert.deepEqual(inspectLeaseProcesses([process.ppid]).get(process.ppid), { alive: null, start: null }));
  });
  assert.equal(processEvidenceSpawns.count, spawns, "nothing was spawned under the lock");
  // T969: each cold answer is a guard violation, so a guarded suite fails when its code depends on a cache it did not fill.
  assert.equal(writeLockSeams.violations.length, 5);
  assert.ok(writeLockSeams.violations.every((v) => v.includes("answered unknown under the store write lock")));
  writeLockSeams.violations.length = 0;
  // A read that reaches the platform under the lock (any path that skips the entry points) fails under the guard.
  assert.throws(() => store.tx(() => readLinuxProcess(process.pid)), { code: "PROC_READ_UNDER_WRITE_LOCK" });
  assert.equal(writeLockSeams.violations.length, 1);
  writeLockSeams.violations.length = 0;
  // A read snapshot (BEGIN, no writer slot) and no transaction read as before.
  assert.equal(store.readTx(() => inspectLeaseProcess(process.pid)).alive, true);
  assert.equal(inspectLeaseProcess(process.pid).alive, true);
  // A table read before the lock still answers inside it.
  assert.ok(procTable(0).size > 0);
  assert.ok(store.tx(() => procTable().size) > 0);
  assert.equal(writeLockSeams.open, 0);
  assert.deepEqual(writeLockSeams.violations, []);
});

test("claim, withHeld, renew and release read real process evidence only outside the write lock", (t) => {
  const store = guarded(t), leases = new IdentityLeases(store), holder = self();
  _resetEvidenceCacheForTests();
  const lease = leases.claim("worker", holder);
  _resetEvidenceCacheForTests();
  assert.equal(leases.withHeld("worker", lease.token, () => { store.set("k", "v"); return 1; }), 1);
  _resetEvidenceCacheForTests();
  assert.equal(leases.renew("worker", lease.token).token, lease.token);
  assert.equal(leases.release("worker", lease.token), true);
  assert.deepEqual(writeLockSeams.violations, []);
});

test("a lease row changed between the evidence read and the transaction is refused", (t) => {
  const store = guarded(t), holder = self();
  let mutate: (() => void) | null = null;
  // The inspect seam runs where the evidence is read: a concurrent writer changes the row right after it.
  const inspect = (pid: number): ProcessEvidence => { const p = inspectLeaseProcess(pid); const m = mutate; mutate = null; m?.(); return p; };
  const leases = new IdentityLeases(store, { inspect });
  const lease = leases.claim("worker", holder);
  // A successor generation (new token) between the read and the lock: the held operation never runs.
  mutate = () => store.db.prepare("UPDATE identity_leases SET token='successor' WHERE name='worker'").run();
  let ran = false;
  assert.throws(() => leases.withHeld("worker", lease.token, () => { ran = true; }), { code: "IDENTITY_LEASE_LOST" });
  assert.equal(ran, false);
  // Same token, a different holder birth: the evidence read does not pair with the new row, so it is re-read once, fresh, and
  // the fresh read refuses (the live process is not the recorded holder).
  store.db.prepare("UPDATE identity_leases SET token=? WHERE name='worker'").run(lease.token);
  mutate = () => store.db.prepare("UPDATE identity_leases SET holder_start='ps-utc:Thu Jan  1 00:00:00 1970' WHERE name='worker'").run();
  assert.throws(() => leases.withHeld("worker", lease.token, () => { ran = true; }), { code: "IDENTITY_LEASE_LOST" });
  assert.equal(ran, false);
  assert.deepEqual(writeLockSeams.violations, []);
});

test("bindSession stores the MCP process start it read before a lock wait that outlasts the locked-table window", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-write-lock-bind-")), node = new MbxNode(home, { host: "alpha" }), prior = writeLockSeams.guard;
  writeLockSeams.guard = true; writeLockSeams.violations.length = 0;
  t.after(() => { writeLockSeams.guard = prior; writeLockSeams.violations.length = 0; node.close(); rmSync(home, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  _resetProcCache();
  // The lock is granted 6 s after it was requested: a table read before the request is past LOCKED_TABLE_MAX_MS inside it.
  const tx = node.store.tx.bind(node.store);
  node.store.tx = <T>(fn: () => T): T => tx(() => { t.mock.timers.tick(6_000); return fn(); });
  node.bindSession({ agent: "worker", cli: "claude", session_id: "s1", pid: process.pid, session_key: "key-1", mcp_pid: process.pid });
  const stored = JSON.parse(node.store.get("mcp-process:key-1")!) as { pid: number; start: string | null };
  assert.equal(stored.pid, process.pid);
  assert.ok(stored.start, "a live MCP process keeps its start across the lock wait");
  assert.deepEqual(writeLockSeams.violations, []);
});

test("a `*` and a `role:` send inside withHeld reach every live session with a cold or expired process table", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-write-lock-audience-")), node = new MbxNode(home, { host: "alpha" }), prior = writeLockSeams.guard;
  const kids = [spawn("sleep", ["60"]), spawn("sleep", ["60"])];
  writeLockSeams.guard = true; writeLockSeams.violations.length = 0;
  t.after(() => { for (const k of kids) k.kill(); writeLockSeams.guard = prior; writeLockSeams.violations.length = 0; node.close(); rmSync(home, { recursive: true, force: true }); });
  await Promise.all(kids.map((k) => new Promise((ok) => k.once("spawn", ok))));
  node.registerAgent("rev-a", { role: "reviewer" }); node.registerAgent("rev-b", { role: "reviewer" });
  _resetProcCache();
  kids.forEach((k, i) => node.bindSession({ agent: i ? "rev-b" : "rev-a", cli: "claude", session_id: `s${i}`, pid: k.pid! }));
  const recorded = node.store.db.prepare("SELECT agent, pid_start FROM sessions ORDER BY agent").all() as { agent: string; pid_start: string | null }[];
  assert.ok(recorded.length === 2 && recorded.every((r) => r.pid_start), "both sessions carry a recorded start");
  const leases = new IdentityLeases(node.store), boss = leases.claim("boss", self());
  const deliveredTo = (id: string) => (node.store.db.prepare("SELECT agent FROM deliveries WHERE msg_id=? ORDER BY agent").all(id) as { agent: string }[]).map((r) => r.agent);
  const send = (to: string) => leases.withHeld("boss", boss.token, () => node.send({ from: "boss", to: [to], subject: to, body: "b" })).envelope.id;
  for (const to of ["*", "role:reviewer"]) {
    // The audience worked out before the transaction (the MCP and CLI send paths): a cold cache is read fresh before the lock.
    _resetProcCache();
    assert.deepEqual(deliveredTo(node.withAudience(() => send(to))), ["rev-a", "rev-b"], `${to}: worked out before the lock`);
    assert.deepEqual(writeLockSeams.violations, []);
    // No audience worked out first and the table expired (older than the locked window): the audience never shrinks.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6_000 });
    assert.deepEqual(deliveredTo(send(to)), ["rev-a", "rev-b"], `${to}: an unknown table under the lock keeps every live session`);
    t.mock.timers.reset();
    assert.ok((writeLockSeams.violations as string[]).some((v) => v.includes("a session liveness read")), "and the guard records the miss");
    writeLockSeams.violations.length = 0;
  }
});
