// T968: no write transaction performs a process-evidence read, and a lease row that changes between the read and the transaction
// is refused (or re-read once, fresh, and then refused).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store.ts";
import { IdentityLeases, inspectLeaseProcess, _resetEvidenceCacheForTests, type LeaseHolder, type ProcessEvidence } from "../src/identity-leases.ts";
import { psEvidenceTable, readProcsFresh, _resetProcCache, procTable } from "../src/proc.ts";
import { writeLockSeams } from "../src/write-lock.ts";

function guarded(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-write-lock-")), store = new Store(home), prior = writeLockSeams.guard;
  writeLockSeams.guard = true; writeLockSeams.violations.length = 0;
  t.after(() => { writeLockSeams.guard = prior; writeLockSeams.violations.length = 0; store.close(); rmSync(home, { recursive: true, force: true }); });
  return store;
}
const self = (): LeaseHolder => ({ pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-aaaa-aaaa-aaaa", cli: "test", sessionId: "s" });

test("the seam fails a process read made while a write transaction is open, and allows it outside one", (t) => {
  const store = guarded(t);
  _resetProcCache(); _resetEvidenceCacheForTests();
  for (const read of [(): unknown => psEvidenceTable(0), (): unknown => readProcsFresh([process.pid]), (): unknown => procTable(0)])
    assert.throws(() => store.tx(read), { code: "PROC_READ_UNDER_WRITE_LOCK" });
  assert.equal(writeLockSeams.violations.length, 3);
  writeLockSeams.violations.length = 0;
  // A nested savepoint is still under the lock; a read snapshot (BEGIN, no writer slot) and no transaction are not.
  assert.throws(() => store.tx(() => store.tx(() => readProcsFresh([process.pid]))), { code: "PROC_READ_UNDER_WRITE_LOCK" });
  writeLockSeams.violations.length = 0;
  assert.doesNotThrow(() => store.readTx(() => readProcsFresh([process.pid])));
  assert.doesNotThrow(() => readProcsFresh([process.pid]));
  assert.equal(writeLockSeams.open, 0);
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
