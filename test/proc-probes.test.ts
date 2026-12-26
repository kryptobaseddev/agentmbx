// T1071: a prefetch probes just the pids it was asked about (the persistent kernel reader) instead of reading a full `ps -A`
// table, and every decision answers exactly as that table's rows would: live, gone, reused (another birth) and unknown alike.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { _resetProcCache, localLstart, recordedStartEpochMs, loopSeams, onEventLoop, prefetchProcEvidence, procSeams, procStart, procTable, provenProcess, sameProcess } from "../src/proc.ts";
import { _stopKernelReader, kernelReaderSeams, readKernelProcs } from "../src/proc-reader.ts";

/** An idle child whose exit is observed from the moment it is spawned, so teardown never waits on a late listener. */
function idle(): { kid: ChildProcess; exited: Promise<unknown> } {
  const kid = spawn("sleep", ["60"], { stdio: "ignore" });
  const exited = new Promise((r) => kid.once("exit", r));
  return { kid, exited };
}
const stop = async (k: { kid: ChildProcess; exited: Promise<unknown> }) => { k.kid.kill("SIGKILL"); await Promise.race([k.exited, delay(5_000)]); };

/** Seams restored after each test; full-table and evidence reads counted (and answered by `table` when given). */
function seams(t: { after: (fn: () => unknown) => void }, table?: { read: () => Promise<string> }) {
  const prior = { platform: procSeams.platform, psAsync: procSeams.psAsync, perl: kernelReaderSeams.perl, script: kernelReaderSeams.script, guard: loopSeams.guard };
  const reads = { table: 0, evidence: 0 };
  procSeams.platform = "darwin";
  procSeams.psAsync = (args, o) => {
    if (args.join(" ").includes("stat=")) { reads.evidence += 1; return prior.psAsync(args, o); }
    reads.table += 1;
    return table ? table.read() : prior.psAsync(args, o);
  };
  loopSeams.guard = true; loopSeams.violations.length = 0;
  _resetProcCache(); _stopKernelReader();
  t.after(() => { Object.assign(procSeams, { platform: prior.platform, psAsync: prior.psAsync }); Object.assign(kernelReaderSeams, { perl: prior.perl, script: prior.script });
    loopSeams.guard = prior.guard; loopSeams.violations.length = 0; _stopKernelReader(); _resetProcCache(); });
  return reads;
}
/** The decisions a handler takes for `pid` against a recorded `start`, on the loop after a prefetch of `pids`. */
async function decide(pids: number[], ask: [number, string][]) {
  const since = await prefetchProcEvidence(() => pids, () => true, { probe: true });
  return onEventLoop(since, () => ask.map(([pid, start]) => ({ pid, same: sameProcess(pid, start), proven: provenProcess(pid, start), start: procStart(pid) })));
}

test("T1071: probes decide live, gone and reused exactly as the full table's rows; an undecided pid reads the table, and a failed table stays unknown",
  { skip: existsSync("/usr/bin/perl") ? false : "no /usr/bin/perl" }, async (t) => {
    const live = idle(), reused = idle(), unknown = idle(), gone = 99_999_990;
    t.after(async () => { await Promise.all([stop(live), stop(reused), stop(unknown)]); });
    const L = live.kid.pid!, R = reused.kid.pid!, U = unknown.kid.pid!, born = 1_766_700_000, reborn = born + 61;
    // The kernel answers: L born `born`, R born `reborn` (its pid was reused since `born` was recorded), G gone, U undecided.
    const fakeReader = (withUnknown: boolean) => {
      Object.assign(kernelReaderSeams, { perl: "/usr/bin/perl", script: `$| = 1; my %a = (${process.pid} => "p:1:${born}", ${process.ppid} => "p:1:${born}", ${L} => "p:1:${born}", ${R} => "p:1:${reborn}", ${gone} => "g", ${U} => "${withUnknown ? "u" : "p:1:" + born}");
        while (my $l = <STDIN>) { my ($q, @p) = split " ", $l; print join(" ", $q, map { $a{$_} // "u" } @p), "\\n"; }` });
      _stopKernelReader();
    };
    // The same moments as a full table shows them: rows for the live processes, none for the gone one.
    const tableText = `${L} 1 ${localLstart(born)}\n${R} 1 ${localLstart(reborn)}\n${U} 1 ${localLstart(born)}\n`;
    const ask: [number, string][] = [[L, localLstart(born)], [R, localLstart(born)], [gone, localLstart(born)]];

    const table = { read: async () => tableText }, reads = seams(t, table);
    fakeReader(false);
    const probed = await decide([L, R, gone, U], ask);
    assert.equal(reads.table, 0, "every pid decided by the kernel: no full table is read");
    assert.deepEqual(probed, [
      { pid: L, same: true, proven: true, start: localLstart(born) },
      { pid: R, same: false, proven: false, start: localLstart(reborn) },
      { pid: gone, same: false, proven: false, start: null },
    ], "live matches its birth; a reused pid reads as reused; a gone pid is not live");
    assert.deepEqual(loopSeams.violations, []);

    // One undecided pid: nothing the kernel said is kept, and the full table answers every pid, with identical decisions.
    _resetProcCache(); fakeReader(true);
    const fromTable = await decide([L, R, gone, U], ask);
    assert.equal(reads.table, 1, "an undecided pid makes the prefetch read the full table");
    assert.deepEqual(fromTable, probed, "the full table's decisions equal the probes'");

    // The table read fails too: the undecided pid stays unknown (never live, never proven, no birth), as before.
    _resetProcCache(); table.read = async () => { throw new Error("ps failed"); };
    const failed = await decide([L, U], [[U, localLstart(born)]]);
    assert.equal(reads.table, 2);
    assert.deepEqual(failed, [{ pid: U, same: false, proven: false, start: null }], "unknown answers unknown");
  });

test("T1071: the real kernel reader's rows equal ps's full table, and a prefetch decides live, dead and reused pids without it",
  { skip: process.platform !== "darwin" || !kernelReaderSeams.perl ? "macOS kernel reader only" : false }, async (t) => {
    const live = idle(), dead = idle();
    t.after(async () => { await Promise.all([stop(live), stop(dead)]); });
    await delay(50);
    const L = live.kid.pid!, D = dead.kid.pid!;
    const reads = seams(t);
    // The full table, off the loop, as the path before T1071 read it.
    const table = procTable(0), lStart = table.get(L)!.start;
    assert.ok(lStart && table.get(D), "both children are in the table");
    await stop(dead);
    const reusedStart = localLstart(recordedStartEpochMs(lStart)! / 1000 - 60);
    const ask: [number, string][] = [[L, lStart], [L, reusedStart], [D, table.get(D)!.start]];
    _resetProcCache();
    const t0 = reads.table;
    const probed = await decide([L, D], ask);
    assert.equal(reads.table, t0, "the prefetch read no full table");
    assert.deepEqual(probed, [
      { pid: L, same: true, proven: true, start: lStart },
      { pid: L, same: false, proven: false, start: lStart },
      { pid: D, same: false, proven: false, start: null },
    ]);
    // The same decisions from a fresh full table (off the loop).
    _resetProcCache();
    const full = ask.map(([pid, start]) => ({ pid, same: sameProcess(pid, start), proven: provenProcess(pid, start), start: procTable(0).get(pid)?.start ?? null }));
    assert.deepEqual(full, probed, "the probes' decisions equal the full table's");
    // Every process the kernel decides renders byte-identically to its ps row (birth second, local zone, ps's %c format).
    _resetProcCache();
    const rows = procTable(0), pids = [...rows.keys()];
    let compared = 0;
    for (let i = 0; i < pids.length; i += 200) {
      const kernel = await readKernelProcs(pids.slice(i, i + 200), 2_000);
      assert.ok(kernel);
      for (const pid of pids.slice(i, i + 200)) {
        const k = kernel.get(pid);
        if (!k || k === "gone") continue;
        assert.equal(localLstart(recordedStartEpochMs(k.start)! / 1000), rows.get(pid)!.start, `pid ${pid}`);
        compared += 1;
      }
    }
    assert.ok(compared > 10, `compared ${compared} processes`);
  });
