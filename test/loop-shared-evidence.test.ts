// T1030: relayed MCP sessions in one process heartbeat concurrently; their prefetches share one ps evidence read. Every call that
// awaited that read (or judged the table fresh) answers from it on the loop, even when the read is slow; a process the table lacks
// stays unknown, never dead, and nothing reads ps synchronously on the loop.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { IdentityLeases, evidenceSettled, inspectLeaseProcess, _resetEvidenceCacheForTests } from "../src/identity-leases.ts";
import { _resetProcCache, _resetPsEvidenceCache, leaseEvidenceSink, loopSeams, onEventLoop, prefetchProcEvidence, procSeams } from "../src/proc.ts";
import { Store } from "../src/store.ts";
import { _stopKernelReader, kernelReaderSeams } from "../src/proc-reader.ts";

const BORN = "Tue Dec 22 17:41:37 2026";
/** `n` idle holder processes, a store with one lease each, and a ps whose evidence (or table) read takes `slow` ms. */
async function fixture(t: TestContext, n: number, slow: { evidence?: number; table?: number }, absent = new Set<number>(), clock = Date.now) {
  const kids = Array.from({ length: n }, () => spawn("sleep", ["60"], { stdio: "ignore" }));
  const home = mkdtempSync(join(tmpdir(), "mbx-loop-shared-")), store = new Store(home);
  const prior = { ...procSeams }, reader = { ...kernelReaderSeams }, guard = loopSeams.guard;
  kernelReaderSeams.perl = null; // these cases are about the shared ps read (T1077 turns the reader on itself)
  t.after(() => {
    Object.assign(procSeams, prior); Object.assign(kernelReaderSeams, reader); _stopKernelReader(); loopSeams.guard = guard; loopSeams.violations.length = 0;
    _resetProcCache(); _resetEvidenceCacheForTests(); store.close(); for (const k of kids) k.kill(); rmSync(home, { recursive: true, force: true });
  });
  _resetProcCache(); _resetEvidenceCacheForTests();
  const pids = kids.map((k) => k.pid!);
  let syncReads = 0, evidenceReads = 0, delays: typeof slow = {}; // setup reads fast; the turns under test use `slow`
  procSeams.platform = "darwin";
  procSeams.ps = () => { syncReads += 1; throw new Error("no synchronous ps"); };
  procSeams.psAsync = async (args) => {
    const evidence = args.join(" ").includes("stat=");
    const wait = evidence ? delays.evidence : delays.table;
    if (wait) await delay(wait);
    const all = [process.pid, process.ppid, ...pids].filter((pid) => !absent.has(pid));
    if (evidence) { evidenceReads += 1; return all.map((pid) => `${pid} S ${BORN}`).join("\n"); }
    return all.map((pid) => `${pid} 1 ${BORN}`).join("\n");
  };
  // Claim every lease with a fast, fresh table, then forget all evidence: each heartbeat starts cold.
  await prefetchProcEvidence(() => pids);
  const leases = new IdentityLeases(store, { clock: () => clock() });
  const held = pids.map((pid, i) => leases.claim(`s${i}`, { pid, start: `ps-utc:${BORN}`, keyFp: "aaaa-bbbb-cccc-dddd", cli: "claude", sessionId: `ses-${i}` }));
  _resetProcCache(); _resetEvidenceCacheForTests();
  loopSeams.guard = true; loopSeams.violations.length = 0;
  delays = slow; evidenceReads = 0;
  /** One session's heartbeat turn, as mcp.ts runs it: prefetch off the loop, then renew on it. */
  const beat = (i: number) => prefetchProcEvidence(() => [pids[i]], evidenceSettled).then((since) => onEventLoop(since, () => {
    try { leases.renew(held[i].name, held[i].token); return "live"; } catch (e) { return (e as { code?: string }).code ?? String(e); }
  }));
  const released = (i: number) => store.db.prepare("SELECT released_at FROM identity_leases WHERE name=?").get(held[i].name)!.released_at;
  const heartbeat = (i: number) => store.db.prepare("SELECT heartbeat_at FROM identity_leases WHERE name=?").get(held[i].name)!.heartbeat_at as number;
  return { pids, beat, released, heartbeat, syncReads: () => syncReads, evidenceReads: () => evidenceReads };
}

test("T1030: a heartbeat that joins a slow shared evidence read renews from it", async t => {
  const f = await fixture(t, 2, { evidence: 1_100 }); // past the table's 1 s window by the time either handler runs
  const first = f.beat(0);
  await delay(5); // the second session's turn begins while the first one's read is in flight
  const results = await Promise.all([first, f.beat(1)]);
  assert.equal(f.evidenceReads(), 1, "the two sessions share one read");
  assert.deepEqual(results, ["live", "live"], "the session that joined the read renews too");
  assert.equal(f.syncReads(), 0);
  assert.deepEqual(loopSeams.violations, []);
});

test("T1030: a heartbeat that judged the table fresh renews after waiting past its window", async t => {
  const f = await fixture(t, 2, {});
  assert.equal(await f.beat(0), "live");
  await f.beat(0); // a fresh table holding both holders, then
  const wall = Date.now(); // the process table's 2 s window passes (wall clock only): its read is due and slow; the evidence
  t.mock.method(Date, "now", () => wall + 2_000); // table (monotonic) is still fresh, so it is not re-read, only waited past
  const prior = procSeams.psAsync;
  procSeams.psAsync = async (args, o) => { if (!args.join(" ").includes("stat=")) await delay(1_100); return prior(args, o); };
  const before = f.evidenceReads();
  assert.equal(await f.beat(1), "live");
  assert.equal(f.evidenceReads(), before, "the fresh table answered");
  assert.deepEqual(loopSeams.violations, []);
});

test("T1030: a holder missing from the shared table stays unknown, never expired", async t => {
  const absent = new Set<number>();
  const f = await fixture(t, 2, { evidence: 1_100 }, absent);
  absent.add(f.pids[1]); // alive, but born after the read began: the table lacks it
  const first = f.beat(0);
  await delay(5);
  assert.deepEqual(await Promise.all([first, f.beat(1)]), ["live", "IDENTITY_STATUS_UNKNOWN"]);
  assert.equal(f.released(1), null, "unknown never expires the lease");
});

test("T1030: many relayed sessions in one process all renew under a slow shared ps, past the 600 s stale boundary", async t => {
  // The lease clock is fake: each round is one 60 s heartbeat tick (MCP_HEARTBEAT_MS), eleven of them cross HEARTBEAT_STALE_MS.
  let now = Date.now();
  const n = 12, f = await fixture(t, n, { evidence: 1_100 }, new Set(), () => now);
  for (let round = 0; round < 11; round++) {
    now += 60_000;
    const turns: Promise<string>[] = [];
    for (let i = 0; i < n; i++) { turns.push(f.beat(i)); await delay(2); }
    assert.deepEqual(await Promise.all(turns), Array(n).fill("live"), `round ${round}: every session renews`);
    for (let i = 0; i < n; i++) assert.equal(f.heartbeat(i), now, `round ${round}: session ${i}'s heartbeat is current, never stale`);
  }
  assert.equal(f.evidenceReads(), 11, "one read per round answers every session");
  assert.equal(f.syncReads(), 0, "no synchronous ps on the MCP loop");
  assert.deepEqual(loopSeams.violations, []);
});

/** T1077: a kernel reader that answers `answers` (pid -> token) and leaves every other pid undecided. */
const fakeReader = (answers: [number, string][]) => {
  Object.assign(kernelReaderSeams, { perl: "/usr/bin/perl", script: `$| = 1; my %a = (${answers.map(([pid, a]) => `${pid} => "${a}"`).join(", ")});
    while (my $l = <STDIN>) { my ($q, @p) = split " ", $l; print join(" ", $q, map { $a{$_} // "u" } @p), "\\n"; }` });
  _stopKernelReader();
};
const noPerl = existsSync("/usr/bin/perl") ? false : "no /usr/bin/perl";
const born = Date.parse(`${BORN} UTC`) / 1000;

test("T1077: when ps times out on a loaded host, the kernel's answer renews every session", { skip: noPerl }, async t => {
  const f = await fixture(t, 12, {});
  fakeReader(f.pids.map((pid) => [pid, `p:1:${born}`]));
  procSeams.psAsync = async () => { throw Object.assign(new Error("timed out"), { killed: true }); };
  // One call judging every holder at once, as a send's receipts do, then each session's own renewal.
  await prefetchProcEvidence(() => f.pids, evidenceSettled);
  assert.ok(f.pids.every((pid) => evidenceSettled(pid)), "every holder is decided without ps");
  assert.deepEqual(await Promise.all(f.pids.map((_, i) => f.beat(i))), Array(12).fill("live"));
  assert.equal(f.syncReads(), 0);
  assert.deepEqual(loopSeams.violations, []);
});

test("T1077: a reused pid still loses its lease, and one the kernel cannot decide stays unknown", { skip: noPerl }, async t => {
  const f = await fixture(t, 2, {});
  fakeReader([[f.pids[0], `p:1:${born + 61}`]]);
  procSeams.psAsync = async () => { throw Object.assign(new Error("timed out"), { killed: true }); };
  const reused = await f.beat(0);
  assert.ok(reused !== "live" && reused !== "IDENTITY_STATUS_UNKNOWN", `another birth is not this holder (${reused})`);
  assert.equal(await f.beat(1), "IDENTITY_STATUS_UNKNOWN");
  assert.equal(f.released(1), null, "unknown never expires the lease");
});

/** The process table is due and takes `ms` to read; its evidence read stays fast. */
function slowTable(t: TestContext, ms: number) {
  const wall = Date.now(), prior = procSeams.psAsync;
  t.mock.method(Date, "now", () => wall + 2_000);
  procSeams.psAsync = async (args, o) => { if (!args.join(" ").includes("stat=")) await delay(ms); return prior(args, o); };
}
const exit = async (kid: ReturnType<typeof spawn>) => { const gone = once(kid, "exit"); kid.kill(); await gone; };

test("T1077: a holder that exited before the call is dead, whatever an older reading or a shared ps table's time says", async t => {
  const f = await fixture(t, 1, {}), own = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { own.kill(); });
  await once(own, "spawn");
  await prefetchProcEvidence(() => f.pids);
  assert.equal(leaseEvidenceSink.keep!(own.pid!, performance.now(), { start: `ps-utc:${BORN}` }), true);
  assert.equal(inspectLeaseProcess(own.pid!).alive, true, "the cached reading answers while it runs");
  await exit(own);
  assert.equal(inspectLeaseProcess(own.pid!).alive, false, "and not once it has exited, even inside the cache window");
  slowTable(t, 1_100);
  const since = await prefetchProcEvidence(() => [own.pid!, ...f.pids], evidenceSettled);
  assert.equal(onEventLoop(since, () => inspectLeaseProcess(own.pid!)).alive, false);
});

test("T1077: an older reading of a running process is not stretched by a shared ps table's time", async t => {
  const f = await fixture(t, 1, {}), own = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { own.kill(); });
  await once(own, "spawn");
  await prefetchProcEvidence(() => f.pids);
  leaseEvidenceSink.keep!(own.pid!, performance.now(), { start: `ps-utc:${BORN}` });
  slowTable(t, 1_100);
  const since = await prefetchProcEvidence(() => [own.pid!, ...f.pids], () => true);
  assert.equal(onEventLoop(since, () => inspectLeaseProcess(own.pid!)).start, null, "its birth is unknown again: it was not read during this call");
});

test("T1077: a running holder renews when its cached reading ages out during a slow table read and ps fails", { skip: noPerl }, async t => {
  const f = await fixture(t, 1, {});
  fakeReader([[f.pids[0], `p:1:${born}`]]);
  assert.equal(await f.beat(0), "live");
  _resetPsEvidenceCache();
  await delay(325);
  slowTable(t, 850);
  const slow = procSeams.psAsync;
  procSeams.psAsync = async (args, o) => { if (args.join(" ").includes("stat=")) throw new Error("timed out"); return slow(args, o); };
  assert.equal(await f.beat(0), "live");
});

test("T1077: a holder we may no longer signal is unknown on a cached reading too: not renewed, not expired", async t => {
  const f = await fixture(t, 1, {}), kill = process.kill.bind(process);
  assert.equal(await f.beat(0), "live");
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === f.pids[0] && signal === 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });
  assert.equal(await f.beat(0), "IDENTITY_STATUS_UNKNOWN");
  assert.equal(f.released(0), null);
});
