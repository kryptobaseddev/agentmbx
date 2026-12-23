// T997: no MCP tool handler reads process state synchronously on the event loop. Every call's process evidence is read off
// the loop first (proc.ts prefetchProcEvidence); the handler answers from it, and a missing answer is unknown, never a read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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
import { inspectLeaseProcess, _resetEvidenceCacheForTests } from "../src/identity-leases.ts";
import { _resetProcCache, loopSeams, onEventLoop, prefetchProcEvidence, procSeams, procTable } from "../src/proc.ts";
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

  const marker = join(root, "reading"), violations = join(root, "violations"), hook = join(root, "hook.mjs");
  // Both the stdio server and its RPC worker inherit --import. The BSD path runs on Linux too; every read costs 350 ms.
  writeFileSync(hook, `
    import { loopSeams, procReadSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { appendFileSync, writeFileSync } from "node:fs";
    import { isMainThread } from "node:worker_threads";
    procSeams.platform = "darwin";
    loopSeams.fresh = true;
    loopSeams.guard = true;
    const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    const onLoop = (what) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, what + "\\n" + new Error().stack + "\\n---\\n"); };
    const { ps, psAsync } = procSeams, readSync = procReadSeams.readSync;
    procSeams.ps = (args, o) => { onLoop("ps " + args.join(" ")); if (isMainThread) stall(); return ps(args, o); };
    procReadSeams.readSync = (pids, ms) => { onLoop("fresh read " + pids.join(",")); if (isMainThread) stall(); return readSync(pids, ms); };
    procSeams.psAsync = async (args, o) => { writeFileSync(${JSON.stringify(marker)}, "1"); await new Promise((r) => setTimeout(r, 350)); return psAsync(args, o); };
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
  try {
    for (const [name, args] of calls) {
      if (existsSync(marker)) unlinkSync(marker);
      let finished = false;
      const answer = client.callTool({ name, arguments: args }).finally(() => { finished = true; });
      const until = Date.now() + 8000;
      while (!finished && !existsSync(marker) && Date.now() < until) await delay(2);
      const start = performance.now();
      await client.ping();
      const elapsed = performance.now() - start, during = !finished;
      const result = await answer;
      assert.notEqual(result.isError, true, `${name} ${JSON.stringify(args)}: ${text(result)}`);
      pings.push(`${name}${args.view ? `:${args.view}` : ""} ${elapsed.toFixed(2)} ms`);
      assert.ok(during && elapsed < 20, `${name}: the ping must finish during the 350 ms read in under 20 ms (${elapsed.toFixed(2)} ms, during=${during})`);
    }
    t.diagnostic(`pings during a 350 ms cold read: ${pings.join(", ")}`);
  } finally { await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous process read (or unprefetched miss) inside a tool handler");
});

test("T997: on the loop a failed or timed-out prefetch answers unknown, never live, and never reads", async t => {
  const prior = { ...procSeams };
  t.after(() => { Object.assign(procSeams, prior); _resetProcCache(); _resetEvidenceCacheForTests(); });
  _resetProcCache(); _resetEvidenceCacheForTests();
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

test("T997: only proc.ts and opencode-provider.ts spawn ps behind the loop guard", () => {
  // Every other synchronous ps spawn in src runs outside MCP tool handlers (CLI, doctor, startup); a new one must justify itself here.
  const allowed = new Set(["proc.ts", "opencode-provider.ts", "mcp-lifecycle.ts", "doctor.ts", "cli.ts", "mcp.ts"]);
  const src = join(import.meta.dirname, "../src"), offenders: string[] = [];
  for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
    const body = readFileSync(join(src, file), "utf8");
    if (/(?:execFileSync|spawnSync)\(\s*"(?:\/bin\/)?ps"|procSeams\.ps\(|procReadSeams\.readSync\(/.test(body) && !allowed.has(file)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
  // mcp.ts spawns ps only to name its client at startup (sh), never from a handler.
  assert.deepEqual([...readFileSync(join(src, "mcp.ts"), "utf8").matchAll(/sh\("\/bin\/ps"/g)].length, 2);
});
