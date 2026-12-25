// T1037: a heartbeat's prefetch judges the process table fresh, then waits on a slow ps evidence read past the table's 2 s
// window. bindSession on the loop must answer the session's birth from the table the call relied on, not report it unknown;
// a session the table lacks stays unknown (never dead), and nothing reads ps synchronously on the loop.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MbxNode } from "../src/node.ts";
import { evidenceSettled, _resetEvidenceCacheForTests } from "../src/identity-leases.ts";
import { _resetProcCache, _resetPsEvidenceCache, loopSeams, onEventLoop, prefetchProcEvidence, procSeams } from "../src/proc.ts";

const BORN = "Tue Dec 22 17:41:37 2026";
/** A node, a live session process, and a ps whose evidence read advances the (fake) wall clock by `slowMs` once armed. */
async function fixture(t: TestContext, inTable: boolean) {
  const kid = spawn("sleep", ["60"], { stdio: "ignore" }), pid = kid.pid!;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-loop-birth-"))), n = new MbxNode(join(root, "home"), { host: "alpha" });
  const prior = { ...procSeams }, guard = loopSeams.guard;
  t.after(() => {
    Object.assign(procSeams, prior); loopSeams.guard = guard; loopSeams.violations.length = 0;
    _resetProcCache(); _resetEvidenceCacheForTests(); n.close(); kid.kill(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let now = Date.now(), slowMs = 0, syncReads = 0;
  t.mock.method(Date, "now", () => now);
  _resetProcCache(); _resetEvidenceCacheForTests();
  procSeams.platform = "darwin";
  procSeams.ps = () => { syncReads += 1; throw new Error("no synchronous ps"); };
  procSeams.psAsync = async (args) => {
    const all = [process.pid, process.ppid, ...(inTable ? [pid] : [])];
    if (!args.join(" ").includes("stat=")) return all.map((p) => `${p} 1 ${BORN}`).join("\n");
    now += slowMs; // a read under load: the handler runs after the process table's 2 s window
    return all.map((p) => `${p} S ${BORN}`).join("\n");
  };
  await prefetchProcEvidence(() => [pid]); // an earlier turn reads both tables
  _resetPsEvidenceCache(); _resetEvidenceCacheForTests(); // the evidence table is cold for this turn
  now += 1_000; // the process table is 1 s old: judged fresh, not re-read
  slowMs = 1_100;
  loopSeams.guard = true; loopSeams.violations.length = 0;
  const since = await prefetchProcEvidence(() => [pid], evidenceSettled);
  const bind = () => onEventLoop(since, () => n.bindSession({ agent: "relayed", cli: "hermes", session_id: "s-relay", pid }));
  const stored = () => n.store.db.prepare("SELECT pid_start FROM sessions WHERE session_id='s-relay'").get() as { pid_start: string | null } | undefined;
  return { bind, stored, syncReads: () => syncReads };
}

test("T1037: a beat that waited past the table's window answers the session birth from the table it judged fresh", async t => {
  const f = await fixture(t, true);
  assert.equal(f.bind(), "relayed");
  assert.equal(f.stored()?.pid_start, BORN, "the session's birth is stored from the table the call relied on");
  assert.equal(f.syncReads(), 0, "no synchronous ps on the MCP loop");
  assert.deepEqual(loopSeams.violations, []);
});

test("T1037: a session the table lacks stays unknown, never stored without a birth", async t => {
  const f = await fixture(t, false);
  assert.throws(f.bind, (e: { code?: string }) => e.code === "IDENTITY_STATUS_UNKNOWN");
  assert.equal(f.stored(), undefined, "nothing is stored");
  assert.equal(f.syncReads(), 0, "no synchronous ps on the MCP loop");
});
