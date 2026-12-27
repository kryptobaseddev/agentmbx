// T1062: mbx_send commits (and so bumps the recipient's wake) without waiting for a fresh ps read. Its own lease answers from
// memory and the recipient's session from its remembered parent; the other holders' table rows and evidence are only for its
// recipient receipts, which are read after the commit. e2e send-to-wake had gone from 5 ms to 48 ms: one full ps before the commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { fingerprint, generateKeyPair } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { loopSeams, procSeams } from "../src/proc.ts";
import { _stopKernelReader, kernelReaderSeams } from "../src/proc-reader.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";
import { noteProject } from "../src/registry.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");

test("T1062: a send commits while every ps read is held; the receipts read the table and evidence after the commit", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-send-wake-")));
  const project = join(root, "alpha-app");
  mkdirSync(project, { recursive: true });
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  const kid = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { kid.kill(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const agent of ["reader", "other", "mcp-user"]) n.registerAgent(agent);
  // The recipient's session is this test process, the server's parent (remembered, as an agent's Claude is), like the bench's.
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "reader-session", pid: process.pid, cwd: project });
  // Another agent's lease is held by a process that is neither the server nor its parent: only the server's reads can answer it.
  new IdentityLeases(n.store).claim("other", { pid: kid.pid!, start: inspectLeaseProcess(kid.pid!).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "other-session" });

  const hold = join(root, "hold"), log = join(root, "reads"), violations = join(root, "violations"), hook = join(root, "hook.mjs");
  // Every ps read (process table or evidence) waits while `hold` exists, and is logged as it starts. Nothing reads ps synchronously on the loop.
  writeFileSync(hook, `
    import { loopSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { kernelReaderSeams } from ${JSON.stringify(new URL("../src/proc-reader.ts", import.meta.url).href)};
    import { appendFileSync, existsSync } from "node:fs";
    import { isMainThread } from "node:worker_threads";
    procSeams.platform = "darwin";
    kernelReaderSeams.perl = null; // every process read is a ps read here, so holding ps holds them all (T1077)
    loopSeams.guard = true;
    const { ps, psAsync } = procSeams;
    procSeams.ps = (args, o) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, "ps " + args.join(" ") + "\\n"); return ps(args, o); };
    procSeams.psAsync = async (args, o) => {
      if (isMainThread) {
        appendFileSync(${JSON.stringify(log)}, (args.join(" ").includes("stat=") ? "evidence" : "table") + "\\n");
        for (let i = 0; i < 1000 && existsSync(${JSON.stringify(hold)}); i++) await new Promise((r) => setTimeout(r, 10));
      }
      return psAsync(args, o);
    };
    process.on("exit", () => { if (isMainThread && loopSeams.violations.length) appendFileSync(${JSON.stringify(violations)}, loopSeams.violations.join("\\n---\\n")); });
  `);
  const client = new Client({ name: "send-wake", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: project, env: { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    const who = await client.callTool({ name: "mbx_whoami", arguments: {} });
    assert.notEqual(who.isError, true, JSON.stringify(who.content));
    // Past the process table's 2 s window and the evidence cache: before this fix, the send read both before it committed.
    await delay(2_100);
    if (existsSync(log)) unlinkSync(log);
    writeFileSync(hold, "1");
    const sent = client.callTool({ name: "mbx_send", arguments: { to: ["reader"], subject: "wake me", body: "x", kind: "request", needs_reply: true } });
    const delivered = () => n.store.db.prepare("SELECT d.state FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='reader' AND m.subject='wake me'").get();
    let committed = false;
    for (let i = 0; i < 500 && !committed; i++) { committed = delivered() !== undefined; if (!committed) await delay(10); }
    assert.ok(committed, "the send commits while every ps read is held: the wake waits for no process read");
    const reads = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
    for (let i = 0; i < 500 && reads().length < 2; i++) await delay(10);
    assert.deepEqual(reads(), ["evidence", "table"], "the receipts read the process table and the evidence after the commit");
    unlinkSync(hold);
    const result = await sent;
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const recipients = (result.structuredContent as { recipients?: { to: string }[] } | undefined)?.recipients ?? [];
    assert.deepEqual(recipients.map((r) => r.to), ["reader"], "the receipt is still read and returned");
  } finally { if (existsSync(hold)) unlinkSync(hold); await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous ps or unprefetched miss inside a tool handler");
});

test("T1062: role: and task: audiences judge a separate session process from the table the send's prefetch read", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-send-audience-")));
  const project = join(root, "alpha-app");
  mkdirSync(project, { recursive: true });
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  const kid = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { kid.kill(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  n.registerAgent("mcp-user"); n.registerAgent("worker", { role: "builder" });
  noteProject(n.store, "worker", project, true);
  // The audience's session is neither the server nor its parent: only a table read answers whether it is live.
  bindWakeLease(n, { agent: "worker", cli: "claude", session_id: "worker-session", pid: kid.pid!, cwd: project });
  n.store.db.prepare("UPDATE sessions SET task='T42' WHERE agent='worker'").run();
  const violations = join(root, "violations"), hook = join(root, "hook.mjs");
  writeFileSync(hook, `
    import { loopSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { appendFileSync } from "node:fs";
    import { isMainThread } from "node:worker_threads";
    // The host's own platform: forcing the BSD path on Linux would compare a ps birth with the session's linux: birth.
    loopSeams.guard = true;
    const { ps } = procSeams;
    procSeams.ps = (args, o) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, "ps " + args.join(" ") + "\\n"); return ps(args, o); };
    process.on("exit", () => { if (isMainThread && loopSeams.violations.length) appendFileSync(${JSON.stringify(violations)}, loopSeams.violations.join("\\n---\\n")); });
  `);
  const client = new Client({ name: "send-audience", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: project, env: { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
    const unbound = await client.callTool({ name: "mbx_send", arguments: { to: ["task:T42"], subject: "unbound", body: "x" } });
    assert.equal(unbound.isError, true);
    assert.match(JSON.stringify(unbound.content), /--project/);
    assert.equal(n.inbox("worker").length, 0);
    noteProject(n.store, "mcp-user", project, true);
    for (const to of ["role:builder", "task:T42"]) {
      await delay(2_100); // the process table aged out: the send's own prefetch must read it for the audience
      const r = await client.callTool({ name: "mbx_send", arguments: { to: [to], subject: `to ${to}`, body: "x" } });
      assert.notEqual(r.isError, true, JSON.stringify(r.content));
      const got = n.store.db.prepare("SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='worker' AND m.subject=?").get(`to ${to}`);
      assert.ok(got, `${to} reaches the live worker session`);
    }
  } finally { await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous ps or unprefetched miss inside a tool handler");
});

// macOS only, as test/mcp-relay-daemon.test.ts: the relay proves its shim with the kernel's peer pid there.
test("T1062: a relayed sender, whose lease holder is the shim, commits on the shim's evidence its prefetch read", { skip: process.platform !== "darwin" }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-send-relay-"))), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: join(import.meta.dirname, "../bin/agentmbx.js") }), { mode: 0o755 });
  const n = new MbxNode(home, { host: "alpha" });
  n.registerAgent("peer");
  const relay = startMcpRelay(n), client = new Client({ name: "send-relay", version: "1" }), guard = loopSeams.guard;
  t.after(async () => { loopSeams.guard = guard; loopSeams.violations.length = 0; await client.close().catch(() => {}); relay.stop(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "relayed", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  const transport = new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" });
  await client.connect(transport);
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
  const holder = (n.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get() as { holder_pid: number }).holder_pid;
  assert.equal(holder, transport.pid, "the lease holder is the shim, not this (daemon) process or its parent");
  loopSeams.guard = true; loopSeams.violations.length = 0;
  await delay(2_100); // the shim's evidence aged out: the send's own prefetch must read it, or its lease is unknown
  const sent = await client.callTool({ name: "mbx_send", arguments: { to: ["peer"], subject: "via relay", body: "x" } });
  assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
  assert.deepEqual(loopSeams.violations, [], "the relayed send's lease check answered from its prefetch");
});

test("T1077: relayed mbx_inbox and mbx_send succeed while every ps read times out; with no evidence at all they still refuse", { skip: process.platform !== "darwin" }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-ps-timeout-"))), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: join(import.meta.dirname, "../bin/agentmbx.js") }), { mode: 0o755 });
  const n = new MbxNode(home, { host: "alpha" });
  n.registerAgent("peer");
  const relay = startMcpRelay(n), client = new Client({ name: "ps-timeout", version: "1" }), psAsync = procSeams.psAsync, perl = kernelReaderSeams.perl;
  t.after(async () => { procSeams.psAsync = psAsync; kernelReaderSeams.perl = perl; _stopKernelReader(); await client.close().catch(() => {}); relay.stop(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "relayed", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" }));
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
  procSeams.psAsync = async () => { throw Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }); };
  const calls = [{ name: "mbx_inbox", arguments: {} }, { name: "mbx_send", arguments: { to: ["peer"], subject: "ps is slow", body: "x" } }];
  for (const call of calls) {
    await delay(2_100); // every cached reading of the shim, this lease's holder, has aged out
    const r = await client.callTool(call);
    assert.notEqual(r.isError, true, `${call.name}: ${JSON.stringify(r.content)}`);
  }
  kernelReaderSeams.perl = null; _stopKernelReader(); // now nothing can read the holder: a real unknown
  for (const call of calls) {
    await delay(2_100);
    const r = await client.callTool(call);
    assert.equal(r.isError, true, call.name);
    assert.match(JSON.stringify(r.content), /process status is unknown/, "the refusal gives the reason");
  }
});

// T1071: with other agents' sessions live (the normal host), the send judges them from per-pid kernel probes, not a full ps table:
// it still commits while every ps read is held. macOS only: the probes are the macOS kernel reader's (Linux reads /proc, no ps).
test("T1071: with five other live sessions, a send after 2 s idle commits while every ps read is held", { skip: process.platform !== "darwin" }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-send-others-")));
  const project = join(root, "alpha-app");
  mkdirSync(project, { recursive: true });
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  // Idle fixture sessions; each exit is observed from its spawn, so teardown never waits on a late listener.
  const kids = Array.from({ length: 5 }, () => { const kid = spawn("sleep", ["60"], { stdio: "ignore" }); return { kid, exited: new Promise((r) => kid.once("exit", r)) }; });
  t.after(async () => {
    for (const k of kids) k.kid.kill("SIGKILL");
    await Promise.race([Promise.all(kids.map((k) => k.exited)), delay(5_000)]);
    n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (const agent of ["reader", "mcp-user"]) n.registerAgent(agent);
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "reader-session", pid: process.pid, cwd: project });
  kids.forEach((k, i) => { n.registerAgent(`other${i}`); bindWakeLease(n, { agent: `other${i}`, cli: "claude", session_id: `other-${i}`, pid: k.kid.pid!, cwd: project }); });

  const hold = join(root, "hold"), violations = join(root, "violations"), hook = join(root, "hook.mjs");
  writeFileSync(hook, `
    import { loopSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { appendFileSync, existsSync } from "node:fs";
    import { isMainThread } from "node:worker_threads";
    loopSeams.guard = true;
    const { ps, psAsync } = procSeams;
    procSeams.ps = (args, o) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, "ps " + args.join(" ") + "\\n"); return ps(args, o); };
    procSeams.psAsync = async (args, o) => {
      if (isMainThread) for (let i = 0; i < 1000 && existsSync(${JSON.stringify(hold)}); i++) await new Promise((r) => setTimeout(r, 10));
      return psAsync(args, o);
    };
    process.on("exit", () => { if (isMainThread && loopSeams.violations.length) appendFileSync(${JSON.stringify(violations)}, loopSeams.violations.join("\\n---\\n")); });
  `);
  const client = new Client({ name: "send-others", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: project, env: { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
    for (const [to, subject] of [[["reader"], "direct"], [["*"], "broadcast"]] as const) {
      await delay(2_100); // past the process table's 2 s window: before T1071 the send read a full table before it committed
      writeFileSync(hold, "1");
      const sent = client.callTool({ name: "mbx_send", arguments: { to, subject, body: "x", kind: "message" } });
      const delivered = () => n.store.db.prepare("SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='reader' AND m.subject=?").get(subject);
      let committed = false;
      for (let i = 0; i < 500 && !committed; i++) { committed = delivered() !== undefined; if (!committed) await delay(10); }
      assert.ok(committed, `${subject}: the send commits while every ps read is held`);
      unlinkSync(hold);
      const result = await sent;
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      if (subject === "broadcast") for (let i = 0; i < 5; i++)
        assert.ok(n.store.db.prepare("SELECT 1 FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent=? AND m.subject='broadcast'").get(`other${i}`), `other${i} is live to the broadcast`);
    }
  } finally { if (existsSync(hold)) unlinkSync(hold); await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous ps or unprefetched miss inside a tool handler");
});
