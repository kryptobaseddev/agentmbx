// T332: lease process evidence reads one full ps table per pass (never `ps -p <list>`, 0.3-0.7 s on macOS), never keeps a
// failed or timed-out read for the retries, and keeps the start strings stored in identity_leases.holder_start and
// sessions.pid_start byte-identical. The ps seam forces the BSD ps path, so these run on Linux CI too.
// T954: with no fresh table, a lookup of one or two pids reads each with its own `ps -p <pid>` (about 2.5 ms, against about
// 30 ms for the table); an unknown targeted read falls back to the table, and a fresh table still answers without a spawn.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { procSeams, procStart, processEvidenceSpawns, readProcsFreshAsync, sleepSync, withProcSnapshot, _resetProcCache, _resetPsEvidenceCache } from "../src/proc.ts";
import { kernelReaderPid, kernelReaderSeams, kernelReaderStats, psUtcStart, readKernelProcs, _stopKernelReader } from "../src/proc-reader.ts";
import { IdentityLeases, inspectLeaseProcess, inspectLeaseProcesses, _resetEvidenceCacheForTests } from "../src/identity-leases.ts";

const EVIDENCE = "pid=,stat=,lstart=", TABLE = "pid=,ppid=,lstart=";
type Row = { pid: number; ppid?: number; stat?: string; utc: string; local?: string };
/** ps -A output as BSD ps prints it: right-aligned pids, %e-padded days, trailing padding. */
const evidenceOut = (rows: Row[]) => rows.map(r => `${String(r.pid).padStart(5)} ${(r.stat ?? "Ss").padEnd(4)} ${r.utc}    `).join("\n") + "\n";
const tableOut = (rows: Row[]) => rows.map(r => `${String(r.pid).padStart(5)} ${String(r.ppid ?? 1).padStart(5)} ${r.local ?? r.utc}    `).join("\n") + "\n";
/** A targeted `ps -o pid=,ppid=,stat=,lstart= -p <pid>`: the one row, or exit 1 with no row, as BSD ps does. */
const targetedOut = (rows: Row[], pid: number) => {
  const r = rows.find(x => x.pid === pid);
  if (!r) throw Object.assign(new Error("ps exited 1"), { status: 1, stdout: "" });
  return `${String(r.pid).padStart(5)} ${String(r.ppid ?? 1).padStart(5)} ${(r.stat ?? "Ss").padEnd(4)} ${r.utc}    \n`;
};
const targetedPid = (args: string[]) => (args.includes("-p") ? Number(args[args.length - 1]) : null);
/** Serves all three reads from `rows`: targeted evidence, the evidence table and the proc table. */
const serve = (rows: Row[]) => (args: string[]) => {
  const pid = targetedPid(args);
  return pid !== null ? targetedOut(rows, pid) : args[2] === EVIDENCE ? evidenceOut(rows) : tableOut(rows);
};
/** identity-leases.ts PS_INSPECT_BUDGET_MS: one inspection's ps reads share this budget (T954). */
const INSPECT_BUDGET_MS = 1_000;
/** T960: a wall-clock bound only catches a hang; the timeouts ps was given prove the budget, whatever the runner's load. */
const SANITY_MS = 5_000;
/** T1007: real reads that check content or counts get this long, so a runner stall past the 1 s production timeout
 *  (a correct, fail-closed unknown) cannot fail them; the T964 2 ms read still proves out of time is unknown. */
const STALL_MS = 10_000;
const timedOut = () => Object.assign(new Error("spawnSync ps ETIMEDOUT"), { code: "ETIMEDOUT" });

/** Swap in a fake BSD ps; every call is recorded. The handler may throw to model a timeout. */
function fakePs(t: TestContext, handler: (args: string[], timeout: number) => string) {
  const saved = { platform: procSeams.platform, ps: procSeams.ps }, calls: string[][] = [], timeouts: number[] = [];
  procSeams.platform = "darwin";
  procSeams.ps = (args, options) => { calls.push(args); timeouts.push(options.timeout ?? Infinity); return handler(args, options.timeout ?? Infinity); };
  _resetEvidenceCacheForTests(); _resetProcCache();
  t.after(() => { Object.assign(procSeams, saved); _resetEvidenceCacheForTests(); _resetProcCache(); });
  return { calls, timeouts, evidenceReads: () => calls.filter(a => a.join(" ") === `-A -o ${EVIDENCE}`).length, targetedReads: () => calls.filter(a => a.includes("-p")).length };
}
function child(t: TestContext) {
  const c = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => c.kill("SIGKILL"));
  return c.pid!;
}
function node(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t332-")), n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  return n;
}

test("start strings keep their formats: holder_start is ps-utc with collapsed spaces, pid_start the raw local lstart", t => {
  const holder = child(t);
  const rows: Row[] = [
    { pid: process.pid, utc: "Sat Oct  3 08:54:57 2026", local: "Sat Oct  3 01:54:57 2026" },
    { pid: holder, stat: "S+", utc: "Mon Sep 28 23:01:02 2026", local: "Mon Sep 28 16:01:02 2026" },
    { pid: process.ppid, stat: "Z", utc: "Fri Oct  2 00:00:01 2026" },
  ];
  fakePs(t, serve(rows));
  const evidence = inspectLeaseProcesses([process.pid, holder, process.ppid]);
  assert.deepEqual(evidence.get(process.pid), { alive: true, start: "ps-utc:Sat Oct 3 08:54:57 2026" });
  assert.deepEqual(evidence.get(holder), { alive: true, start: "ps-utc:Mon Sep 28 23:01:02 2026" });
  assert.deepEqual(evidence.get(process.ppid), { alive: false, start: null }, "a zombie is dead, as before");
  // sessions.pid_start (procStart, hud.ts sameSession) is untouched: local time, %e padding kept.
  assert.equal(procStart(process.pid), "Sat Oct  3 01:54:57 2026");
  assert.equal(procStart(holder), "Mon Sep 28 16:01:02 2026");
});

test("real ps: the full-table strings equal the former per-pid ps -p reads", { skip: process.platform === "linux" ? "Linux reads /proc (proc-linux.test.ts)" : false }, () => {
  _resetEvidenceCacheForTests(); _resetProcCache();
  const pids = [process.pid, process.ppid], evidence = inspectLeaseProcesses(pids);
  for (const pid of pids) {
    // The pre-T332 lease read, verbatim: ps -p in UTC, parsed by the same expression.
    const old = execFileSync("ps", ["-p", String(pid), "-o", EVIDENCE], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" } }).trim();
    const m = /^\s*(\d+)\s+(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/.exec(old)!;
    assert.equal(evidence.get(pid)?.start, `ps-utc:${m[3].replace(/\s+/g, " ")}`);
    assert.match(evidence.get(pid)!.start!, /^ps-utc:[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/);
    const local = execFileSync("ps", ["-p", String(pid), "-o", TABLE], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
    assert.equal(procStart(pid), /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(local)![3]);
  }
  _resetEvidenceCacheForTests();
});

test("darwin: one full-table read per pass, filtered in process, never ps -p <list>", t => {
  const n = node(t), a = child(t), b = child(t), c = child(t);
  const rows: Row[] = [process.pid, process.ppid, a, b, c].map((pid, i) => ({ pid, utc: `Sat Oct  3 08:5${i}:00 2026` }));
  const ps = fakePs(t, serve(rows));
  const start = (pid: number) => `ps-utc:Sat Oct 3 08:5${rows.findIndex(r => r.pid === pid)}:00 2026`;
  const spawns = processEvidenceSpawns.count;
  withProcSnapshot(() => {
    const leases = new IdentityLeases(n.store);
    assert.equal(inspectLeaseProcess(process.pid).start, start(process.pid));
    const claimed = leases.claim("holder", { pid: a, start: start(a), keyFp: "aaaa-bbbb-cccc-dddd", cli: "kimi", sessionId: "s1" });
    leases.prepare(["holder"], [b, c, process.ppid], () => assert.equal(leases.withHeld("holder", claimed.token, () => 7), 7));
    assert.deepEqual([...inspectLeaseProcesses([a, b, c]).values()].map(e => e.start), [start(a), start(b), start(c)]);
  });
  // T954: the two cold single-pid lookups before the table (this process, then the claimed holder) read one `ps -p <pid>`
  // each; the three-pid prepare reads the one table, and every later pid of the pass is answered from it or the cache.
  assert.equal(ps.evidenceReads(), 1, "the pass read at most one ps -A");
  assert.deepEqual(ps.calls.filter(args => args.includes("-p")).map(targetedPid), [process.pid, a], "one ps -p per cold pid, before the table");
  assert.ok(ps.calls.every(args => !args.includes("-p") || /^\d+$/.test(args[args.length - 1])), "never ps -p <list>");
  assert.equal(processEvidenceSpawns.count - spawns, 3, "the pass asks for evidence and does not read the proc table");
});

test("T591: a proc snapshot that never reads the table spawns no ps", t => {
  const rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026", local: "Sat Oct  3 01:00:00 2026" }];
  const ps = fakePs(t, serve(rows));
  const spawns = processEvidenceSpawns.count;
  assert.equal(withProcSnapshot(() => 7), 7);
  assert.equal(processEvidenceSpawns.count, spawns, "a scope that does not ask for a row spawns nothing");
  assert.equal(ps.calls.length, 0);
  withProcSnapshot(() => { assert.equal(procStart(process.pid), "Sat Oct  3 01:00:00 2026"); });
  assert.equal(processEvidenceSpawns.count - spawns, 1, "the first read inside a scope costs one table");
  withProcSnapshot(() => { procStart(process.pid); });
  assert.equal(processEvidenceSpawns.count - spawns, 1, "a second scope inside the 2s cache does not read again");
});

test("T591: a settled self check does not re-read ps after the evidence table cache is dropped", t => {
  const rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026" }];
  const ps = fakePs(t, serve(rows));
  assert.equal(inspectLeaseProcess(process.pid).start, "ps-utc:Sat Oct 3 08:00:00 2026");
  assert.equal(ps.targetedReads(), 1, "T954: a cold self check reads one ps -p");
  _resetPsEvidenceCache();
  const spawns = processEvidenceSpawns.count;
  assert.equal(inspectLeaseProcess(process.pid).alive, true);
  assert.equal(processEvidenceSpawns.count, spawns, "the lifetime self cache is not the 1s table");
  assert.equal(ps.calls.length, 1);
});

test("T591: a linux proc snapshot never spawns ps", t => {
  const saved = procSeams.platform;
  procSeams.platform = "linux";
  _resetProcCache();
  t.after(() => { procSeams.platform = saved; _resetProcCache(); });
  const before = processEvidenceSpawns.count;
  withProcSnapshot(() => { procStart(process.pid); });
  assert.equal(processEvidenceSpawns.count, before);
});

test("a failed or timed-out ps is never cached: the next inspection reads again", t => {
  const holder = child(t), rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026" }, { pid: holder, utc: "Sat Oct  3 08:01:00 2026" }];
  let failures = 2; // T954: the targeted read and its table fallback both time out
  const ps = fakePs(t, args => {
    if (targetedPid(args) === null && args[2] !== EVIDENCE) return tableOut(rows);
    if (failures-- > 0) { sleepSync(300); throw timedOut(); }
    return serve(rows)(args);
  });
  assert.deepEqual(inspectLeaseProcesses([holder]).get(holder), { alive: true, start: null }, "a timeout is unknown, not dead");
  assert.deepEqual([ps.targetedReads(), ps.evidenceReads()], [1, 1]);
  // Well inside the 1 s cache window: the unknown answer was not kept, so this probes ps again.
  assert.deepEqual(inspectLeaseProcesses([holder]).get(holder), { alive: true, start: "ps-utc:Sat Oct 3 08:01:00 2026" });
  assert.deepEqual([ps.targetedReads(), ps.evidenceReads()], [2, 1]);
  inspectLeaseProcesses([holder]);
  assert.deepEqual([ps.targetedReads(), ps.evidenceReads()], [2, 1], "a complete answer is cached as before");
});

test("a slow ps timeout does not poison the 250/500 ms retries of a held operation", t => {
  const n = node(t), holder = child(t);
  const rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026" }, { pid: holder, utc: "Sat Oct  3 08:01:00 2026" }];
  let failures = 0;
  const ps = fakePs(t, (args, timeout) => {
    if (targetedPid(args) === null && args[2] !== EVIDENCE) return tableOut(rows);
    // A slow-ps episode: every evidence read (targeted or table) runs 600 ms or until its timeout, then times out.
    if (failures-- > 0) { sleepSync(Math.min(600, timeout)); throw timedOut(); }
    return serve(rows)(args);
  });
  const leases = new IdentityLeases(n.store);
  const claimed = leases.claim("holder", { pid: holder, start: "ps-utc:Sat Oct 3 08:01:00 2026", keyFp: "aaaa-bbbb-cccc-dddd", cli: "kimi", sessionId: "s1" });
  _resetEvidenceCacheForTests();
  // The next ps runs 600 ms, then times out (under load, the old ps -p hit its 1 s timeout), and so does its table fallback. T954:
  // the two share one 1 s budget, so the fallback gets the 400 ms left and the inspection costs what one slow read did.
  failures = 2;
  const reads = ps.calls.length, began = performance.now();
  assert.equal(withProcSnapshot(() => leases.withHeld("holder", claimed.token, () => 42)), 42);
  const elapsed = performance.now() - began;
  // A cached timeout would survive the 250 ms retry and need the 500 ms one: the first retry reading ps again (third call) and
  // succeeding (no fourth) is the proof, by call sequence rather than by wall clock (T960: macOS runners took 1.5 s).
  assert.deepEqual(ps.calls.slice(reads).map(args => targetedPid(args) ?? args.join(" ")), [holder, `-A -o ${EVIDENCE}`, holder], "the first retry read ps again");
  const [first, fallback] = ps.timeouts.slice(reads);
  assert.ok(first <= INSPECT_BUDGET_MS, `the first read got ${first} ms`);
  assert.ok(fallback <= INSPECT_BUDGET_MS - 600, `the table fallback got only what the 600 ms read left of the budget (${fallback} ms)`);
  assert.ok(elapsed < SANITY_MS, `succeeded on the first retry (${Math.round(elapsed)} ms)`);
});

test("a live pid missing from a shared table reads once more; a pid proven gone is an answer", t => {
  const late = child(t), gone = spawn("true");
  const x = child(t), y = child(t);
  let rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026" }, { pid: process.ppid, utc: "Sat Oct  3 07:00:00 2026" },
    { pid: x, utc: "Sat Oct  3 08:00:01 2026" }, { pid: y, utc: "Sat Oct  3 08:00:02 2026" }];
  const ps = fakePs(t, args => serve(rows)(args));
  return new Promise<void>(resolve => gone.on("exit", () => setTimeout(resolve, 50))).then(() => {
    inspectLeaseProcesses([process.ppid, x, y]); // three pids read the table (T954: one or two read ps -p each)
    assert.equal(ps.evidenceReads(), 1);
    // The shared table predates `late` (alive, absent): one fresh read finds it.
    rows = [...rows, { pid: late, utc: "Sat Oct  3 08:02:00 2026" }];
    assert.equal(inspectLeaseProcesses([late]).get(late)?.start, "ps-utc:Sat Oct 3 08:02:00 2026");
    assert.equal(ps.evidenceReads(), 2);
    // A reaped pid is absent and answers ESRCH: a genuine "no such pid", served from the table without another read.
    assert.deepEqual(inspectLeaseProcesses([gone.pid!]).get(gone.pid!), { alive: false, start: null });
    assert.deepEqual(inspectLeaseProcesses([gone.pid!]).get(gone.pid!), { alive: false, start: null });
    assert.equal(ps.evidenceReads(), 2);
    assert.equal(ps.targetedReads(), 0, "a fresh table answers; no ps -p");
  });
});

test("an answer from a shared table is cached from the table's read time, not from when it was asked (T340)", t => {
  const a = child(t), b = child(t), c = child(t), d = child(t);
  const rows: Row[] = [{ pid: process.pid, utc: "Sat Oct  3 08:00:00 2026" }, { pid: a, utc: "Sat Oct  3 08:01:00 2026" }, { pid: b, utc: "Sat Oct  3 08:02:00 2026" },
    { pid: c, utc: "Sat Oct  3 08:03:00 2026" }, { pid: d, utc: "Sat Oct  3 08:04:00 2026" }];
  const ps = fakePs(t, serve(rows));
  inspectLeaseProcesses([a, c, d]); // reads the table (T954: three pids; one or two read ps -p each)
  sleepSync(600);
  assert.equal(inspectLeaseProcesses([b]).get(b)?.start, "ps-utc:Sat Oct 3 08:02:00 2026", "served from the shared table");
  assert.equal(ps.evidenceReads(), 1);
  sleepSync(500);
  // 1.1 s after the read: stamped with the time it was asked, b's answer would still look 0.5 s old and skip this read.
  inspectLeaseProcesses([b]);
  assert.equal(ps.evidenceReads() + ps.targetedReads(), 2, "the answer expired with the table it came from");
  assert.equal(ps.targetedReads(), 1, "T954: with the table expired, the one pid reads ps -p");
});

test("T954: a cold lookup of one or two pids reads ps -p per pid; an unknown read falls back to the table", t => {
  const a = child(t), b = child(t), c = child(t), d = child(t);
  const rows: Row[] = [a, b, c, d].map((pid, i) => ({ pid, utc: `Sat Oct  3 08:0${i}:00 2026` }));
  const start = (pid: number) => `ps-utc:Sat Oct 3 08:0${rows.findIndex(r => r.pid === pid)}:00 2026`;
  let failTargeted = 0;
  const ps = fakePs(t, args => {
    if (targetedPid(args) !== null && failTargeted-- > 0) throw timedOut();
    return serve(rows)(args);
  });
  const seen = () => ps.calls.map(args => targetedPid(args) ?? args.join(" "));
  assert.deepEqual([...inspectLeaseProcesses([a, b]).values()].map(e => e.start), [start(a), start(b)]);
  assert.deepEqual(seen(), [a, b], "one ps -p per pid, no table");
  _resetEvidenceCacheForTests(); ps.calls.length = 0;
  failTargeted = 1;
  assert.equal(inspectLeaseProcesses([a]).get(a)?.start, start(a), "the table answers an unknown targeted read");
  assert.deepEqual(seen(), [a, `-A -o ${EVIDENCE}`]);
  _resetEvidenceCacheForTests(); ps.calls.length = 0;
  inspectLeaseProcesses([a, b, c]); // three pids: one table
  assert.equal(inspectLeaseProcesses([d]).get(d)?.start, start(d), "a fresh table answers a cold pid");
  assert.deepEqual(seen(), [`-A -o ${EVIDENCE}`], "no ps -p while the table is fresh");
});

test("T954: a two-pid mix answers the read that succeeded and sends only the failed pid to the table", t => {
  const a = child(t), b = child(t);
  const rows: Row[] = [{ pid: a, utc: "Sat Oct  3 08:01:00 2026" }, { pid: b, utc: "Sat Oct  3 08:02:00 2026" }];
  const ps = fakePs(t, args => { if (targetedPid(args) === b) throw timedOut(); return serve(rows)(args); });
  const got = inspectLeaseProcesses([a, b]);
  assert.deepEqual(got.get(a), { alive: true, start: "ps-utc:Sat Oct 3 08:01:00 2026" });
  assert.deepEqual(got.get(b), { alive: true, start: "ps-utc:Sat Oct 3 08:02:00 2026" }, "the table answers b");
  assert.deepEqual(ps.calls.map(args => targetedPid(args) ?? args.join(" ")), [a, b, `-A -o ${EVIDENCE}`]);
});

test("T954: an inspection's answers are stamped with the oldest read any of them came from (Math.min)", { skip: process.getuid?.() === 0 ? "root may signal every pid" : false }, t => {
  const x = child(t);
  const rows: Row[] = [{ pid: 1, utc: "Sat Oct  3 07:00:00 2026" }, { pid: x, utc: "Sat Oct  3 08:01:00 2026" }];
  const ps = fakePs(t, serve(rows));
  inspectLeaseProcesses([1]); // T0: pid 1 (EPERM) keeps its targeted row
  sleepSync(600);
  // T0 + 600: pid 1 answers from the T0 row and x reads now; the pair is stamped T0, the older read.
  assert.equal(inspectLeaseProcesses([1, x]).get(x)?.start, "ps-utc:Sat Oct 3 08:01:00 2026");
  assert.deepEqual(ps.calls.map(targetedPid), [1, x]);
  sleepSync(500);
  // T0 + 1100: stamped with its own read, x would still be cached for 500 ms; stamped T0, it has expired.
  inspectLeaseProcesses([x]);
  assert.deepEqual(ps.calls.map(targetedPid), [1, x, x], "x expired with the oldest read of its inspection");
});

test("T954: a dead pid whose targeted read timed out is dead only by ESRCH", t => {
  const gone = spawn("true");
  return new Promise<void>(resolve => gone.on("exit", () => setTimeout(resolve, 50))).then(() => {
    const ps = fakePs(t, (args, timeout) => { sleepSync(Math.min(600, timeout)); throw timedOut(); });
    const began = performance.now();
    assert.deepEqual(inspectLeaseProcesses([gone.pid!]).get(gone.pid!), { alive: false, start: null }, "ESRCH proves it gone");
    assert.deepEqual(ps.calls.map(args => targetedPid(args) ?? args.join(" ")), [gone.pid!, `-A -o ${EVIDENCE}`]);
    // T960: the timeouts ps was given prove the shared budget; the elapsed time only rules out a hang.
    assert.ok(ps.timeouts[0] <= INSPECT_BUDGET_MS && ps.timeouts[1] <= INSPECT_BUDGET_MS - 600,
      `the targeted read and the table share one budget (timeouts ${ps.timeouts.join(", ")} ms)`);
    assert.ok(performance.now() - began < SANITY_MS);
    // A live pid whose reads all time out is unknown, never dead.
    const live = child(t);
    assert.deepEqual(inspectLeaseProcesses([live]).get(live), { alive: true, start: null });
  });
});

test("T954: a pid we may not signal answers its start from a fresh targeted row, without another ps", { skip: process.getuid?.() === 0 ? "root may signal every pid" : false }, t => {
  const rows: Row[] = [{ pid: 1, utc: "Sat Oct  3 07:00:00 2026" }];
  const ps = fakePs(t, serve(rows));
  assert.deepEqual(inspectLeaseProcesses([1]).get(1), { alive: null, start: "ps-utc:Sat Oct 3 07:00:00 2026" }, "EPERM: unknown liveness");
  assert.deepEqual(inspectLeaseProcesses([1]).get(1), { alive: null, start: "ps-utc:Sat Oct 3 07:00:00 2026" });
  assert.equal(ps.calls.length, 1, "the row answers within the cache window");
  sleepSync(1_050);
  inspectLeaseProcesses([1]);
  assert.equal(ps.calls.length, 2, "and expires with it");
});

// ---- T964: the persistent kernel reader (macOS) ---------------------------------------------------------------------------
const darwinOnly = { skip: process.platform !== "darwin" ? "the kernel reader is macOS only" : false };
const psRow = (pid: number) => {
  const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(execFileSync("ps", ["-o", "ppid=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" } }))!;
  return { ppid: Number(m[1]), start: `ps-utc:${m[2].replace(/\s+/g, " ")}` };
};
/** Swap the reader's script for this test (the next read starts a reader running it). T1007: t.after hooks run first in, first
 *  out, so each restores the real script, never the one the previous swap left (that left "sleep 30" for the next test). */
const REAL_READER_SCRIPT = kernelReaderSeams.script;
function readerScript(t: TestContext, script: string) {
  kernelReaderSeams.script = script; _stopKernelReader();
  t.after(() => { kernelReaderSeams.script = REAL_READER_SCRIPT; _stopKernelReader(); });
}

test("T964: psUtcStart prints a birth second as ps-utc lstart does (unpadded day, UTC)", () => {
  assert.equal(psUtcStart(Date.UTC(2026, 11, 8, 2, 6, 9) / 1000), "ps-utc:Tue Dec 8 02:06:09 2026");
  assert.equal(psUtcStart(Date.UTC(2026, 9, 21, 23, 59, 59) / 1000), "ps-utc:Wed Oct 21 23:59:59 2026");
});

test("T964: the kernel reader's parent and birth equal ps for the same processes, so leases claimed under ps still match", darwinOnly, async t => {
  const pids = [process.pid, process.ppid, child(t)];
  const k = await readKernelProcs(pids, STALL_MS);
  for (const pid of pids) assert.deepEqual(k?.get(pid), psRow(pid), `pid ${pid}`);
});

test("T964: every read asks the kernel at query time: a zombie and an exit are seen on the very next read", darwinOnly, async t => {
  // A parent that forks a sleeping child, kills it on the first line (a zombie: not reaped) and reaps it on the second.
  const parent = spawn("/usr/bin/perl", ["-e", '$| = 1; my $c = fork; if (!$c) { sleep 60; exit 0 } print "$c\\n"; <STDIN>; kill 9, $c; sleep 1; print "z\\n"; <STDIN>; waitpid $c, 0; print "r\\n"; <STDIN>;'], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => parent.kill("SIGKILL"));
  const lines: string[] = [], waiters: (() => void)[] = [];
  parent.stdout.setEncoding("utf8").on("data", (d: string) => { lines.push(...d.split("\n").filter(Boolean)); waiters.splice(0).forEach(w => w()); });
  const line = async (n: number) => { while (lines.length < n) await new Promise<void>(r => waiters.push(r)); return lines[n - 1]!; };
  const pid = Number(await line(1));
  const spawns = processEvidenceSpawns.count, answered = kernelReaderStats.answered;
  assert.deepEqual((await readProcsFreshAsync([pid], STALL_MS)).get(pid), psRow(pid));
  assert.deepEqual([processEvidenceSpawns.count, kernelReaderStats.answered], [spawns, answered + 1], "the kernel answered: no ps");
  parent.stdin.write("\n"); await line(2);
  assert.equal((await readProcsFreshAsync([pid], STALL_MS)).get(pid), "gone", "a zombie is gone on the next read (ps decides what proc_info cannot)");
  parent.stdin.write("\n"); await line(3);
  const before = processEvidenceSpawns.count;
  assert.equal((await readProcsFreshAsync([pid], STALL_MS)).get(pid), "gone");
  assert.equal(processEvidenceSpawns.count, before, "a reaped pid is gone by the kernel's ESRCH, no ps");
});

test("T964: a crashed, hung or malformed reader falls back to ps for that read and restarts; out of time is unknown; Linux never asks it", darwinOnly, async t => {
  const pid = child(t), want = psRow(pid);
  // Crash: the reader this test started is killed while a read is in flight; ps answers that read, the next starts a reader.
  readerScript(t, kernelReaderSeams.script);
  await readKernelProcs([pid], STALL_MS);
  const crashed = kernelReaderPid()!, starts = kernelReaderStats.starts;
  const inFlight = readProcsFreshAsync([pid], STALL_MS);
  process.kill(crashed, "SIGKILL");
  assert.deepEqual((await inFlight).get(pid), want);
  while (kernelReaderPid() === crashed) await new Promise(r => setTimeout(r, 10));
  const answered = kernelReaderStats.answered;
  assert.deepEqual((await readProcsFreshAsync([pid], STALL_MS)).get(pid), want);
  assert.ok(kernelReaderStats.starts > starts && kernelReaderStats.answered === answered + 1, "a new reader answers the next read");
  // Hang: the reader's share of the timeout passes, it is killed, and ps answers with the time left.
  readerScript(t, "sleep 30");
  const began = performance.now(), spawns = processEvidenceSpawns.count;
  assert.deepEqual((await readProcsFreshAsync([pid], STALL_MS)).get(pid), want);
  assert.ok(performance.now() - began >= 200 && processEvidenceSpawns.count === spawns + 1, "ps read after the reader's 200 ms");
  assert.equal(kernelReaderPid(), null, "the hung reader was killed");
  // Out of time: the reader's share ran out and nothing is left for ps: unknown, never an answer.
  assert.equal((await readProcsFreshAsync([pid], 2)).get(pid), null);
  // Malformed: ps answers, and the reader is killed.
  readerScript(t, '$| = 1; while (<STDIN>) { print "1 p:x:y\\n" }');
  assert.deepEqual((await readProcsFreshAsync([pid], STALL_MS)).get(pid), want);
  assert.equal(kernelReaderPid(), null, "the malformed reader was killed");
  // Linux reads /proc and never the reader.
  const saved = procSeams.platform, asked = kernelReaderStats.answered;
  procSeams.platform = "linux";
  try { await readProcsFreshAsync([pid]); } finally { procSeams.platform = saved; }
  assert.equal(kernelReaderStats.answered, asked);
});

test("T965: a batch over TARGETED_MAX pids reads one ps table and never asks, or restarts, the kernel reader", darwinOnly, async t => {
  const pid = child(t);
  // T1009: the warm-up must answer. A reader script leaked from an earlier test never answers: fail here, not 10 s slower.
  assert.deepEqual((await readKernelProcs([pid], STALL_MS))?.get(pid), psRow(pid), "the warm-up reader answered");
  const live = kernelReaderPid(), starts = kernelReaderStats.starts, answered = kernelReaderStats.answered, spawns = processEvidenceSpawns.count;
  const pids = [pid, process.pid, process.ppid, ...Array.from({ length: 6 }, (_, i) => 3_000_000 + i)];
  assert.ok(pids.length > 8);
  const got = await readProcsFreshAsync(pids, STALL_MS);
  assert.deepEqual(got.get(pid), psRow(pid));
  assert.deepEqual([kernelReaderStats.answered, kernelReaderStats.starts, kernelReaderPid(), processEvidenceSpawns.count], [answered, starts, live, spawns + 1],
    "one ps table; the reader was neither asked nor restarted");
});
