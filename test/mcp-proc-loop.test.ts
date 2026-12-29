// T997: no MCP tool handler reads process state synchronously on the event loop. Every call's process evidence is read off
// the loop first (proc.ts prefetchProcEvidence); the handler answers from it, and a missing answer is unknown, never a read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { canonical, signData } from "../src/crypto.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { noteProject } from "../src/registry.ts";
import { inspectLeaseProcess, _resetEvidenceCacheForTests, type IdentityLease } from "../src/identity-leases.ts";
import { refuseSelfTakeover } from "../src/identity-takeover.ts";
import type { IdentityControlDescriptor } from "../src/identity-control.ts";
import { _resetProcCache, loopSeams, onEventLoop, prefetchProcEvidence, procSeams, procStart, procTable } from "../src/proc.ts";
import { kernelReaderSeams } from "../src/proc-reader.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");
const text = (r: Awaited<ReturnType<Client["callTool"]>>) => JSON.stringify(r.content);

test("T997: a cold process read never stalls an unrelated ping, and no handler reads ps on the loop", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-loop-")));
  const project = join(root, "alpha-app");
  mkdirSync(join(project, ".cleo"), { recursive: true });
  writeFileSync(join(project, ".cleo/project-id"), "alpha-id\n");
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  t.after(() => { n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const agent of ["reader", "sender", "mcp-user"]) n.registerAgent(agent);
  noteProject(n.store, "reader", project, true);
  // A live holder the server must read (this test process is neither the server nor its parent).
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "reader-session", pid: process.pid, cwd: project });
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  const record = makeLead({ project, agent: "mcp-user", host: n.host, ownerPub: owner.publicKey });
  storeLead(n, record, signData(owner.privateKey, canonical(record)));
  const incoming = n.send({ from: "sender", to: ["mcp-user"], project, kind: "request", needs_reply: true, subject: "question", body: "x" }).envelope;

  const marker = join(root, "reading"), violations = join(root, "violations"), hook = join(root, "hook.mjs"), lags = join(root, "lags");
  // Both the stdio server and its RPC worker inherit --import. The BSD path runs on Linux too; every read costs 350 ms.
  writeFileSync(hook, `
    import { loopSeams, procReadSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { appendFileSync } from "node:fs";
    import { rename, writeFile } from "node:fs/promises";
    import { Session } from "node:inspector";
    import { PerformanceObserver } from "node:perf_hooks";
    import { isMainThread, threadId } from "node:worker_threads";
    procSeams.platform = "darwin";
    loopSeams.fresh = true;
    loopSeams.guard = true;
    const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    const onLoop = (what) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, what + "\\n" + new Error().stack + "\\n---\\n"); };
    const { ps, psAsync } = procSeams, readSync = procReadSeams.readSync;
    procSeams.ps = (args, o) => { onLoop("ps " + args.join(" ")); if (isMainThread) stall(); return ps(args, o); };
    procReadSeams.readSync = (pids, ms) => { onLoop("fresh read " + pids.join(",")); if (isMainThread) stall(); return readSync(pids, ms); };
    // The server's own loop: the longest gap between 2 ms ticks while an injected read waits, so a slow ping is attributed to this
    // loop (a stall here) or to the client process and host (no stall here).
    // A CPU profile of each read's window names what held the longest gap (its busiest stack, or GC), so a failure names its cause.
    // It samples at V8's default 1 ms: a finer interval costs the loop enough on a slow runner to distort the window it measures.
    let tick = performance.now(), gap = 0, gc = 0, active = 0, marks = 0, started = Promise.resolve();
    const session = new Session();
    const post = (m, p = {}) => new Promise((res, rej) => session.post(m, p, (e, v) => (e ? rej(e) : res(v))));
    if (isMainThread) {
      setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - tick); tick = now; }, 2).unref();
      new PerformanceObserver((list) => { for (const e of list.getEntries()) gc = Math.max(gc, e.duration); }).observe({ entryTypes: ["gc"] });
      session.connect();
      await post("Profiler.enable"); await post("Profiler.setSamplingInterval", { interval: 1000 });
    }
    const held = (profile) => {
      const byId = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map();
      for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      let run = [], runMs = 0, best = [], bestMs = 0;
      profile.samples.forEach((id, i) => {
        const name = byId.get(id).callFrame.functionName;
        if (name === "(idle)" || name === "(program)") { if (runMs > bestMs) { best = run; bestMs = runMs; } run = []; runMs = 0; }
        else { run.push(id); runMs += (profile.timeDeltas[i + 1] ?? 0) / 1000; }
      });
      if (runMs > bestMs) { best = run; bestMs = runMs; }
      const counts = new Map();
      for (const id of best) {
        const frames = [];
        for (let x = id; x !== undefined && frames.length < 6; x = parent.get(x)) {
          const f = byId.get(x).callFrame;
          if (f.functionName !== "(root)") frames.push((f.functionName || "(anon)") + " " + f.url.split("/").pop() + ":" + (f.lineNumber + 1));
        }
        const k = frames.join(" < ");
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      const top = [...counts].sort((a, b) => b[1] - a[1])[0];
      return top ? "busiest run about " + bestMs.toFixed(1) + " ms, mostly " + top[0] : "no busy run";
    };
    procSeams.psAsync = async (args, o) => {
      // The profiler starts before the marker, so its own start-up is not inside the measured window.
      const first = isMainThread && active++ === 0;
      if (first) started = post("Profiler.start").then(() => { tick = performance.now(); gap = 0; gc = 0; });
      try {
      if (isMainThread) await started;
      // The marker is written off the loop and appears only when complete (rename): a synchronous write here stalls the very loop
      // this window measures (writeFileSync held it about 22 ms on macos-15 CI), and the client could ping while it was still open.
      // Concurrent reads (on any thread) each write their own temporary name, so no rename can lose its source to another read.
      const tmp = ${JSON.stringify(marker)} + "." + process.pid + "." + threadId + "." + (++marks);
      await writeFile(tmp, "1"); await rename(tmp, ${JSON.stringify(marker)});
      await new Promise((r) => setTimeout(r, 350));
      if (first) {
        // The window's gap is taken before Profiler.stop: serializing the profile blocks the loop itself (33 ms on macos-15 CI).
        const windowGap = gap, windowGc = gc, { profile } = await post("Profiler.stop");
        appendFileSync(${JSON.stringify(lags)}, windowGap.toFixed(2) + "\\t" + windowGc.toFixed(2) + "\\t" + (windowGap > 10 ? held(profile) : "") + "\\n");
      }
      } finally { if (isMainThread) active--; }
      return psAsync(args, o);
    };
    process.on("exit", () => { if (isMainThread && loopSeams.violations.length) appendFileSync(${JSON.stringify(violations)}, loopSeams.violations.join("\\n---\\n")); });
  `);
  const client = new Client({ name: "loop-ping", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: project, env: { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  const calls: [string, Record<string, unknown>][] = [
    ["mbx_whoami", {}], ["mbx_inbox", {}], ["mbx_agents", {}], ["mbx_identity", { action: "list" }],
    ["mbx_send", { to: ["reader"], subject: "hello", body: "x", needs_reply: true }], ["mbx_reply", { id: incoming.id, body: "answer" }],
    ["mbx_thread", { id: incoming.id }], ["mbx_project", {}], ["mbx_project", { view: "office" }], ["mbx_project", { view: "context" }],
  ];
  const pings: string[] = [];
  let seen = 0, clientTick = performance.now(), clientGap = 0;
  // An independent sentinel: this test process's own loop gap over each ping. A host stall shows on both sides; a server stall only there.
  const sentinel = setInterval(() => { const now = performance.now(); clientGap = Math.max(clientGap, now - clientTick); clientTick = now; }, 2);
  t.after(() => clearInterval(sentinel));
  try {
    for (const [name, args] of calls) {
      if (existsSync(marker)) unlinkSync(marker);
      let finished = false;
      const answer = client.callTool({ name, arguments: args }).finally(() => { finished = true; });
      const until = Date.now() + 8000;
      while (!finished && !existsSync(marker) && Date.now() < until) await delay(2);
      clientTick = performance.now(); clientGap = 0;
      const start = performance.now();
      await client.ping();
      const elapsed = performance.now() - start, during = !finished, clientLoop = Math.max(clientGap, performance.now() - clientTick);
      const result = await answer;
      assert.notEqual(result.isError, true, `${name} ${JSON.stringify(args)}: ${text(result)}`);
      const lines = existsSync(lags) ? readFileSync(lags, "utf8").trim().split("\n").map((l) => l.split("\t")) : [];
      const window = lines.slice(seen).sort((a, b) => Number(b[0]) - Number(a[0]))[0] ?? ["0", "0", ""];
      seen = lines.length;
      const server = `server loop gap ${window[0]} ms, longest GC ${window[1]} ms${window[2] ? `, ${window[2]}` : ""}; client loop gap ${clientLoop.toFixed(2)} ms`;
      pings.push(`${name}${args.view ? `:${args.view}` : ""} ${elapsed.toFixed(2)} ms (${server})`);
      assert.ok(during && elapsed < 20, `${name}: the ping must finish during the 350 ms read in under 20 ms (${elapsed.toFixed(2)} ms, during=${during}; ${server})`);
    }
    t.diagnostic(`pings during a 350 ms cold read: ${pings.join(", ")}`);
  } finally { await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous process read (or unprefetched miss) inside a tool handler");
});

test("T997: on the loop a failed or timed-out prefetch answers unknown, never live, and never reads", async t => {
  const prior = { ...procSeams };
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); });
  _resetProcCache(); _resetEvidenceCacheForTests();
  const perl = kernelReaderSeams.perl;
  kernelReaderSeams.perl = null; // no kernel reader either (T1077): nothing answers
  t.after(() => { kernelReaderSeams.perl = perl; });
  let syncReads = 0;
  procSeams.platform = "darwin";
  procSeams.ps = () => { syncReads += 1; return ""; };
  procSeams.psAsync = () => Promise.reject(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }));
  const since = await prefetchProcEvidence();
  const [table, evidence] = onEventLoop(since, () => [procTable(), inspectLeaseProcess(process.ppid)] as const);
  assert.equal(table.size, 0, "no table: every recorded start is unconfirmed");
  assert.equal(evidence.start, null, "no birth, so a lease can never be judged live");
  assert.equal(syncReads, 0, "nothing reads synchronously on the loop");
});

test("T1000: on the loop, after the table cache aged out, this process and its parent still answer procStart from memory", async t => {
  const prior = { ...procSeams };
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); });
  _resetProcCache(); _resetEvidenceCacheForTests();
  let tableReads = 0;
  procSeams.platform = "darwin";
  procSeams.ps = () => { throw new Error("no synchronous read on the loop"); };
  procSeams.psAsync = async (args) => {
    if (args.join(" ").includes("stat=")) return `${process.pid} S Tue Dec 22 17:41:37 2026\n${process.ppid} S Tue Dec 22 17:41:36 2026\n`;
    tableReads += 1;
    return `${process.pid} ${process.ppid} Tue Dec 22 09:41:37 2026\n${process.ppid} 1 Tue Dec 22 09:41:36 2026\n`;
  };
  await prefetchProcEvidence();
  assert.equal(tableReads, 1, "the cold call reads the table once and remembers both births");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 5_000); // the cache window (2 s) has passed, as between two slow MCP calls
  const since = await prefetchProcEvidence();
  assert.equal(tableReads, 1, "known births need no table read");
  const [table, self, parent] = onEventLoop(since, () => [procTable(), procStart(process.pid), procStart(process.ppid)] as const);
  assert.equal(table.size, 0, "the aged table does not answer on the loop");
  assert.equal(self, "Tue Dec 22 09:41:37 2026");
  assert.equal(parent, "Tue Dec 22 09:41:36 2026", "a session bound on the loop keeps its pid_start (the hermes claim lost it on macos-15-intel)");
});

test("T997: a holder born after the cached evidence table makes the prefetch read it again", async t => {
  const prior = { ...procSeams };
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); });
  _resetProcCache(); _resetEvidenceCacheForTests();
  let evidenceReads = 0;
  procSeams.platform = "darwin";
  procSeams.psAsync = async (args) => {
    if (args.join(" ").includes("stat=")) { evidenceReads += 1; return "    1 Ss   Tue Dec 22 17:41:37 2026\n"; }
    return "    1     0 Tue Dec 22 17:41:37 2026\n";
  };
  const others = (pid: number) => pid === process.pid || pid === process.ppid;
  await prefetchProcEvidence(() => [1], others);
  await prefetchProcEvidence(() => [1], others);
  assert.equal(evidenceReads, 1, "a fresh table that holds every unsettled pid answers");
  await prefetchProcEvidence(() => [1], () => true);
  assert.equal(evidenceReads, 1, "settled evidence needs no read");
  await prefetchProcEvidence(() => [1], (pid) => pid === process.ppid);
  assert.equal(evidenceReads, 2, "a live unsettled pid missing from the table reads it again");
});

test("T997: a takeover self-check on the loop still refuses the caller's own OpenCode MCP", async t => {
  const prior = { ...procSeams };
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); });
  // One opencode serve, two node runtimes under it, one MCP under each; a second serve owns an unrelated MCP.
  const tree: [number, number, string][] = [[90000, 1, "/opt/oc/opencode"], [90001, 90000, "/opt/node/bin/node"], [90002, 90000, "/opt/node/bin/node"],
    [90011, 90001, "/opt/node/bin/node"], [90012, 90002, "/opt/node/bin/node"], [90100, 1, "/opt/oc/opencode"], [90101, 90100, "/opt/node/bin/node"],
    [90111, 90101, "/opt/node/bin/node"]];
  let argvFails = false, syncReads = 0;
  procSeams.platform = "darwin";
  procSeams.ps = () => { syncReads += 1; return ""; };
  procSeams.psAsync = async (args) => {
    const o = args.join(" ");
    if (o.includes("args=")) { if (argvFails) throw new Error("timed out"); return tree.map(([pid, , exe]) => `${pid} ${exe} serve`).join("\n"); }
    if (o.includes("ppid=")) return tree.map(([pid, ppid]) => `${pid} ${ppid} Tue Dec 22 17:41:37 2026`).join("\n");
    return "";
  };
  const claimant = { cli: "opencode", lease_session_id: "ses", mcp_pid: 90012, parent_pid: 90002 } as IdentityControlDescriptor;
  const check = async (holder: number) => {
    _resetProcCache();
    const row = { released_at: null, cli: "opencode", session_id: "ses", holder_pid: holder, holder_start: "born" } as IdentityLease;
    const since = await prefetchProcEvidence(() => [], () => true, { argv: true });
    return onEventLoop(since, () => { try { refuseSelfTakeover(row, claimant, { alive: true, start: "born" }, Date.now()); return "allowed"; } catch (e) { return (e as { code?: string }).code; } });
  };
  assert.equal(await check(90011), "IDENTITY_TAKEOVER_REFUSED", "a sibling MCP under the same serve is the caller's own");
  assert.equal(await check(90111), "allowed", "an MCP under another serve may be taken over");
  argvFails = true;
  assert.equal(await check(90111), "IDENTITY_TAKEOVER_REFUSED", "an unknown argv read stays locked");
  assert.equal(syncReads, 0, "nothing reads synchronously on the loop");
});

test("T997: a synchronous ps or lsof spawn lives only in these non-handler functions", () => {
  // Each entry is a reviewed, non-handler site (CLI, doctor, startup) or a reader behind the loop guard. A new site, even in an
  // allowed file, fails here until it is reviewed. pane-title.ts (T1154) runs only in the session-start and prompt hooks, bounded to 1 s.
  const allowed = ["cli.ts:run", "doctor.ts:listenerPid", "doctor.ts:storeBusyChecks", "mcp-lifecycle.ts:lsofStdioAddresses",
    "mcp-lifecycle.ts:mbxProcessInventory", "mcp.ts:detectHost", "opencode-provider.ts:darwinArgv0", "opencode-provider.ts:processArgsTable",
    "pane-title.ts:foregroundInOrca", "proc.ts:procSeams", "proc.ts:psEvidenceTable", "proc.ts:readProcTable", "proc.ts:readProcsFresh", "proc.ts:readSyncImpl"];
  const call = /(?:execFileSync|spawnSync)\(\s*(?:"(?:\/bin\/)?(?:ps|lsof)"|LSOF)|sh\("\/bin\/ps"|procSeams\.ps\(|procReadSeams\.readSync\(/;
  const decl = /^(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let)\s+(\w+)\s*[:=])/;
  const src = join(import.meta.dirname, "../src"), sites = new Set<string>();
  for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
    const lines = readFileSync(join(src, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!call.test(line)) return;
      let j = i;
      while (j >= 0 && !decl.test(lines[j])) j--;
      const m = j >= 0 ? decl.exec(lines[j]) : null;
      sites.add(`${file}:${m ? m[1] ?? m[2] : "<module>"}`);
    });
  }
  assert.deepEqual([...sites].sort(), allowed);
});

test("T1000: a session whose provider is not this server's parent (re-exec, relay) binds on the loop with its real birth, never NULL", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-loop-provider-")));
  // The provider: a separate, idle process (it only waits), so the session's pid is neither the server nor its parent.
  const provider = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  const client = new Client({ name: "hermes", version: "test" });
  t.after(async () => { await client.close(); provider.kill(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  let born: string | null = null;
  for (let i = 0; i < 100 && !born; i++) { born = inspectLeaseProcess(provider.pid!).start; if (!born) await delay(20); }
  assert.ok(born, "the provider's birth is readable");
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: root, AGENTMBX_DEV: "1", MBX_HOME: n.home, MBX_CLI: "hermes", MBX_NO_DESKTOP: "1",
    MBX_AGENT: "relayed", MBX_MCP_REEXEC: "1", MBX_MCP_PROVIDER_PID: String(provider.pid), MBX_MCP_PROVIDER_START: born! };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: root, env }));
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
  const released = await client.callTool({ name: "mbx_identity", arguments: { action: "release" } });
  assert.notEqual(released.isError, true, text(released));
  n.store.db.prepare("DELETE FROM sessions WHERE pid=?").run(provider.pid!); // the provider's first bind is the claim below
  await delay(2_500); // the server's process table cache (2 s) has aged out, as between two calls on a slow runner
  const claimed = await client.callTool({ name: "mbx_identity", arguments: { action: "claim", name: "relayed" } });
  const rows = n.store.db.prepare("SELECT pid_start FROM sessions WHERE pid=?").all(provider.pid!) as { pid_start: string | null }[];
  if (claimed.isError) assert.equal(rows.length, 0, "a refused bind stores nothing");
  else {
    assert.ok(rows.length > 0, "the claim bound the provider's session");
    assert.ok(rows.every((r) => r.pid_start !== null), `the bind stored the provider's birth, never NULL: ${JSON.stringify(rows)}`);
  }
  assert.notEqual(claimed.isError, true, `with the provider prefetched the claim succeeds: ${text(claimed)}`);
});

test("T1000: on the loop, bindSession refuses a session whose birth the prefetch did not read instead of storing NULL", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-loop-bind-")));
  const prior = { ...procSeams };
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  _resetProcCache(); _resetEvidenceCacheForTests();
  procSeams.platform = "darwin";
  procSeams.ps = () => { throw new Error("no synchronous read on the loop"); };
  procSeams.psAsync = () => Promise.reject(new Error("timed out"));
  const since = await prefetchProcEvidence();
  const other = process.ppid + 1_000_000; // neither this process nor its parent: no remembered birth
  const bind = () => onEventLoop(since, () => n.bindSession({ agent: "relayed", cli: "hermes", session_id: "s-relay", pid: other }));
  assert.throws(bind, (e: { code?: string }) => e.code === "IDENTITY_STATUS_UNKNOWN");
  assert.equal(n.store.db.prepare("SELECT COUNT(*) n FROM sessions").get()!.n, 0, "nothing is stored");
});
