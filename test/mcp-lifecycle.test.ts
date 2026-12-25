// T317: repeated in-place reloads must not leave a chain of nested MCP processes.
// Exec replacement keeps the PID and client pipe. Unsupported runtimes retain the bounded legacy proxy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";
import { psEvidenceTable } from "../src/proc.ts";
import { recordMcpGeneration } from "../src/mcp-lifecycle.ts";
import { execFileSync } from "node:child_process";
import { z } from "zod";

const RELOADS = 3;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const countLiveMcpProcesses = (install: string) => {
  const lines = String(execFileSync("/bin/ps", ["-eo", "pid,args"])).split("\n");
  return lines.filter(l => l.includes(join(install, "bin/agentmbx.js")) && l.includes(" mcp")).length;
};

// T1000: slowProxy is a seam in this test's own preload (no host load): the original proxy's process read of the generation it follows
// is held, as a slow ps on a loaded runner can hold it, until the test releases it after that generation has handed over and exited.
// The proxy must then follow the newer record instead of closing the transport for the generation it read before the check.
// T1008: the hold engages only on a record that carries a birth, so the proxy's birthless-first-sighting grace can never mask the
// close, and the test releases it explicitly and waits for that poll's outcome, so the old proxy closes every run.
for (const [forceLegacy, slowProxy] of [[false, false], [true, false], [true, true]]) test(`after ${RELOADS} reloads ${slowProxy ? "unsupported exec survives a proxy whose process reads outlast each handover" : forceLegacy ? "unsupported exec retains only proxy and server" : "exec leaves one MCP"}`,
  // The seam holds the ps read; Linux answers process evidence from /proc instead, with no seam, and the proxy logic is shared.
  { skip: slowProxy && process.platform === "linux" ? "the seam holds the macOS ps read; Linux reads /proc" : false }, async t => {
  const execSupported = !forceLegacy && typeof process.execve === "function";
  const root = mkdtempSync(join(tmpdir(), "mbx-lifecycle-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  // Model a build-change trigger: the running mcp.js is missing a tool and will be replaced.
  const mcpPath = join(install, "dist/mcp.js"), currentMcp = readFileSync(mcpPath, "utf8");
  const start = currentMcp.indexOf('server.registerTool("mbx_replay",');
  const end = currentMcp.indexOf('server.registerTool("mbx_ack",', start);
  assert.ok(start >= 0 && end > start, "fixture must remove exactly the replay registration");
  writeFileSync(mcpPath, currentMcp.slice(0, start) + currentMcp.slice(end));
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");

  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "lifecycle-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "lifecycle-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  delete env.AGENTMBX_DEV;
  delete env.MBX_MCP_REEXEC;
  delete env.MBX_MCP_REEXEC_BUILD;
  delete env.MBX_MCP_DETACHED;
  delete env.MBX_MCP_PROVIDER_PID;
  const stalled = join(root, "proxy-stalled-on"), release = join(root, "proxy-release"), polls = join(root, "proxy-polls");
  if (forceLegacy) {
    const preload = join(root, "unsupported-exec.mjs");
    const stall = !slowProxy ? "" : `
      if (!process.env.MBX_MCP_REEXEC) {
        const { procReadSeams } = await import(${JSON.stringify(new URL(`file://${join(install, "dist/proc.js")}`).href)});
        const { readFileSync, writeFileSync } = await import("node:fs");
        const record = ${JSON.stringify(join(home, "mcp-generation"))} + "/" + process.pid, read = procReadSeams.readSync;
        const { existsSync } = await import("node:fs");
        const followed = () => { try { return JSON.parse(readFileSync(record, "utf8")); } catch { return null; } };
        procReadSeams.readSync = (pids, ms) => {
          const target = followed()?.start ? followed().pid : null, row = target && pids.includes(target) ? read([target], ms).get(target) : null;
          // Not this proxy's own child: a stalled parent could not reap it, so it would never read as gone.
          if (row && row !== "gone" && row.ppid !== process.pid && !existsSync(${JSON.stringify(release)})) {
            writeFileSync(${JSON.stringify(stalled)}, String(target));
            // Held until the test releases it; the bound only keeps a broken run from hanging.
            for (let t = Date.now(); Date.now() - t < 30_000 && !existsSync(${JSON.stringify(release)});) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          }
          return read(pids, ms);
        };
        // Count the lifecycle polls this proxy completes; a poll that closes the transport exits before it is counted.
        const every = globalThis.setInterval; let completed = 0;
        globalThis.setInterval = function (fn, ms, ...rest) {
          if (ms !== 2000 || !String(fn).includes("MBX_MCP_ORIGINAL_PID")) return every.call(this, fn, ms, ...rest);
          return every.call(this, (...args) => { fn(...args); writeFileSync(${JSON.stringify(polls)}, String(++completed)); }, ms, ...rest);
        };
      }`;
    writeFileSync(preload, `process.execve = undefined;${stall}`);
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`;
  }

  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "lifecycle-reader", role: "builder" } })).isError, true);

  const holderPids: number[] = [], holderTokens: string[] = [];
  const pushHolderPid = () => {
    const row = node.store.db.prepare("SELECT holder_pid,token FROM identity_leases WHERE name=?").get("lifecycle-reader") as { holder_pid: number; token: string } | undefined;
    assert.ok(row, "lease row must exist");
    if (holderTokens.length) assert.notEqual(row.token, holderTokens[holderTokens.length - 1], "reload must acquire a fresh lease token");
    holderPids.push(row.holder_pid); holderTokens.push(row.token);
  };
  pushHolderPid();

  for (let generation = 1; generation <= RELOADS; generation++) {
    // Restore the missing tool so the replacement can serve it; append a no-op to cli.js so the
    // code fingerprint changes and a handover is triggered.
    if (generation === 1) writeFileSync(mcpPath, currentMcp);
    // slowProxy: deploy only once the proxy's process read is held on the server about to hand over (its own child excepted).
    if (slowProxy && generation >= 3) {
      const held = () => existsSync(stalled) && readFileSync(stalled, "utf8") === String(holderPids[holderPids.length - 1]);
      for (let t = Date.now(); Date.now() - t < 10_000 && !held();) await new Promise(r => setTimeout(r, 25));
      assert.ok(held(), "the proxy's process read must be held on the server about to hand over");
    }
    appendFileSync(join(install, "dist/cli.js"), `\n// deployed build ${generation}\n`);
    assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true, "trigger call must finish");

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = node.store.db.prepare("SELECT holder_pid, token, released_at FROM identity_leases WHERE name=?").get("lifecycle-reader") as { holder_pid: number; token: string; released_at: string | null } | undefined;
      if (row && row.token !== holderTokens[holderTokens.length - 1] && row.released_at === null) break;
      await new Promise(r => setTimeout(r, 25));
    }
    // A fresh lease precedes boot fingerprint capture; wait for tools before deploying again.
    assert.ok((await client.listTools()).tools.some(t => t.name === "mbx_replay"), "replacement must finish startup");
    pushHolderPid();

    // The original proxy (generation 1) stays on its transport; every re-exec generation in between
    // must have exited once it spawned its replacement. No N+1 chain. ps evidence is cached for up to 1 s,
    // so refresh it explicitly and retry briefly while the exited generation is reaped by its parent.
    const waitForDead = (pid: number, label: string) => {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        psEvidenceTable(0);
        const evidence = inspectLeaseProcess(pid);
        if (evidence.alive !== true) return;
      }
      assert.fail(`${label} pid ${pid} must not still be alive (stderr: ${stderrLines.join(" | ")})`);
    };
    for (let i = 1; !execSupported && i < holderPids.length - 1; i++) {
      waitForDead(holderPids[i], `re-exec generation ${i + 1}`);
    }

    // The current generation is the only live lease-holding MCP process. ps evidence is cached for up to
    // 1 s, so refresh it explicitly and retry briefly while the new generation is fully started.
    const current = holderPids[holderPids.length - 1];
    let evidence = inspectLeaseProcess(current);
    for (let i = 0; i < 20 && evidence.alive !== true; i++) {
      await new Promise(r => setTimeout(r, 100));
      psEvidenceTable(0);
      evidence = inspectLeaseProcess(current);
    }
    if (evidence.alive !== true) {
      assert.fail(`current generation ${holderPids.length} pid ${current} must be alive (evidence=${JSON.stringify(evidence)}; stderr: ${stderrLines.join(" | ")})`);
    }

    const live = countLiveMcpProcesses(install);
    if (execSupported) {
      assert.equal(current, holderPids[0], "exec preserves the original provider-launched PID");
      assert.equal(live, 1, `expected one MCP after reload ${generation}; stderr: ${stderrLines.join(" | ")}`);
    } else assert.ok(live <= 2, "unsupported exec retains only the original proxy plus current server");
    // slowProxy: the server the proxy's read is held on has handed over and exited; release the read and see that poll through.
    if (slowProxy && generation >= 3) {
      const proxy = transport.pid!, completed = () => existsSync(polls) ? Number(readFileSync(polls, "utf8")) : 0, before = completed();
      writeFileSync(release, "");
      for (let t = Date.now(); Date.now() - t < 30_000 && completed() === before && alive(proxy);) await new Promise(r => setTimeout(r, 25));
      assert.ok(alive(proxy), `the proxy must not close the transport for a generation that already handed over (stderr: ${stderrLines.join(" | ")})`);
      assert.ok(completed() > before, "the held proxy poll must complete");
    }
  }

  // Sanity: the final server can still serve.
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  if (forceLegacy) assert.match(stderrLines.join(""), /exec replacement unavailable; using legacy spawn handover/);
});

// T449: after reloads, closing the provider transport must stop the original proxy too. The T317 keep-alive
// waited on stdin.once("end"), but stdin is paused during handover and never emits "end", leaking the proxy.
test("closing stdin stops every MCP process after 2 reloads", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-lifecycle-eof-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  const mcpPath = join(install, "dist/mcp.js"), source = readFileSync(mcpPath, "utf8");
  assert.ok(source.includes("const boot = codeFingerprint();"), "fixture must delay boot fingerprint capture");
  // Reproduce a replacement descheduled between lease publication and fingerprint capture.
  const currentMcp = source.replace("const boot = codeFingerprint();", "await new Promise(resolve => setTimeout(resolve, 250)); const boot = codeFingerprint();");
  const start = currentMcp.indexOf('server.registerTool("mbx_replay",');
  const end = currentMcp.indexOf('server.registerTool("mbx_ack",', start);
  assert.ok(start >= 0 && end > start, "fixture must remove exactly the replay registration");
  writeFileSync(mcpPath, currentMcp.slice(0, start) + currentMcp.slice(end));
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");

  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "lifecycle-eof", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "eof-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  delete env.AGENTMBX_DEV; delete env.MBX_MCP_REEXEC; delete env.MBX_MCP_REEXEC_BUILD; delete env.MBX_MCP_DETACHED; delete env.MBX_MCP_PROVIDER_PID;

  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "eof-reader", role: "builder" } })).isError, true);

  const holderPids: number[] = [], holderTokens: string[] = [];
  const pushHolderPid = () => {
    const row = node.store.db.prepare("SELECT holder_pid,token FROM identity_leases WHERE name=?").get("eof-reader") as { holder_pid: number; token: string } | undefined;
    assert.ok(row, "lease row must exist");
    if (holderTokens.length) assert.notEqual(row.token, holderTokens[holderTokens.length - 1], "reload must acquire a fresh lease token");
    holderPids.push(row.holder_pid); holderTokens.push(row.token);
  };
  pushHolderPid();

  for (let generation = 1; generation <= 2; generation++) {
    if (generation === 1) writeFileSync(mcpPath, currentMcp);
    appendFileSync(join(install, "dist/cli.js"), `\n// deployed build ${generation}\n`);
    assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true, "trigger call must finish");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = node.store.db.prepare("SELECT holder_pid, token, released_at FROM identity_leases WHERE name=?").get("eof-reader") as { holder_pid: number; token: string; released_at: string | null } | undefined;
      if (row && row.token !== holderTokens[holderTokens.length - 1] && row.released_at === null) break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok((await client.listTools()).tools.some(t => t.name === "mbx_replay"), "replacement must finish startup");
    pushHolderPid();
  }

  // Close the provider transport: stdin EOF for the whole process tree.
  await client.close();

  // Every MCP process for this session must exit within the deadline: the original proxy watches the
  // generation record and exits when the current generation dies on EOF.
  const deadline = Date.now() + 15_000;
  let live = countLiveMcpProcesses(install);
  while (live > 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
    live = countLiveMcpProcesses(install);
  }
  assert.equal(live, 0, `expected zero live MCP processes after stdin close, found ${live} (pids=${holderPids.join(",")}; stderr: ${stderrLines.join(" | ")})`);
});

// T449: when the current generation crashes, the original proxy must exit so the provider sees the transport
// close instead of hanging on a dead session.
test("a crashed current generation closes the provider transport", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-lifecycle-crash-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  const mcpPath = join(install, "dist/mcp.js"), currentMcp = readFileSync(mcpPath, "utf8");
  const start = currentMcp.indexOf('server.registerTool("mbx_replay",');
  const end = currentMcp.indexOf('server.registerTool("mbx_ack",', start);
  assert.ok(start >= 0 && end > start, "fixture must remove exactly the replay registration");
  writeFileSync(mcpPath, currentMcp.slice(0, start) + currentMcp.slice(end));
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");

  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "lifecycle-crash", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "crash-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  delete env.AGENTMBX_DEV; delete env.MBX_MCP_REEXEC; delete env.MBX_MCP_REEXEC_BUILD; delete env.MBX_MCP_DETACHED; delete env.MBX_MCP_PROVIDER_PID;

  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "crash-reader", role: "builder" } })).isError, true);

  const holderPids: number[] = [], holderTokens: string[] = [];
  const pushHolderPid = () => {
    const row = node.store.db.prepare("SELECT holder_pid,token FROM identity_leases WHERE name=?").get("crash-reader") as { holder_pid: number; token: string } | undefined;
    assert.ok(row, "lease row must exist");
    if (holderTokens.length) assert.notEqual(row.token, holderTokens[holderTokens.length - 1], "reload must acquire a fresh lease token");
    holderPids.push(row.holder_pid); holderTokens.push(row.token);
  };
  pushHolderPid();

  // One reload.
  writeFileSync(mcpPath, currentMcp);
  appendFileSync(join(install, "dist/cli.js"), `\n// deployed build 1\n`);
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true, "trigger call must finish");
  const reloadDeadline = Date.now() + 10_000;
  while (Date.now() < reloadDeadline) {
    const row = node.store.db.prepare("SELECT holder_pid, token, released_at FROM identity_leases WHERE name=?").get("crash-reader") as { holder_pid: number; token: string; released_at: string | null } | undefined;
    if (row && row.token !== holderTokens[holderTokens.length - 1] && row.released_at === null) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok((await client.listTools()).tools.some(t => t.name === "mbx_replay"), "replacement must finish startup");
  pushHolderPid();

  // Crash the current generation (SIGKILL, never the graceful path).
  const current = holderPids[holderPids.length - 1];
  process.kill(current, "SIGKILL");

  // The original proxy must exit and the transport must close. The client sees the close.
  const closePromise = new Promise<void>(resolve => {
    (transport as unknown as { onclose?: () => void }).onclose = () => resolve();
    setTimeout(resolve, 15_000);
  });
  await closePromise;

  // No MCP processes remain for this session.
  const deadline = Date.now() + 10_000;
  let live = countLiveMcpProcesses(install);
  while (live > 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 250));
    live = countLiveMcpProcesses(install);
  }
  assert.equal(live, 0, `expected zero live MCP processes after current-generation crash, found ${live} (pids=${holderPids.join(",")}; stderr: ${stderrLines.join(" | ")})`);
});

// T1000, T1014: a spawn handler's write is a compare-and-set on the generation sequence: it never replaces a newer generation's record.
// The record an older build's proxy follows stays plain {pid,start}; `recorded` parses it as that build (16e99218) did, strictly.
test("a late generation record never replaces a newer generation's record", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-generation-cas-")), original = 4_000_001, older = 4_000_002, newer = 4_000_003;
  const dir = join(home, "mcp-generation"), legacy = join(dir, String(original));
  const birth = z.string().min(1).max(300).nullable(), pid = z.number().int().min(2).max(2 ** 31 - 1);
  const recorded = () => z.object({ pid, start: birth }).strict().parse(JSON.parse(readFileSync(legacy, "utf8")));
  try {
    mkdirSync(dir);
    writeFileSync(legacy, JSON.stringify({ pid: older, start: null }));
    recordMcpGeneration(home, original, { pid: newer, start: null, seq: 3 });
    assert.equal(recorded().pid, newer, "an older build's record, without a number, never blocks the write");
    recordMcpGeneration(home, original, { pid: 4_000_004, start: null, seq: 2 });
    assert.equal(recorded().pid, newer, "a write with a lower number is skipped");
    recordMcpGeneration(home, original, { pid: 4_000_004, start: null, seq: 3 });
    assert.equal(recorded().pid, newer, "another generation's write with the same number is skipped");
    recordMcpGeneration(home, original, { pid: newer, start: "ps-utc:Mon Oct 12 11:00:00 2026", seq: 3 });
    assert.deepEqual(recorded(), { pid: newer, start: "ps-utc:Mon Oct 12 11:00:00 2026" }, "a generation records its own birth");
    assert.deepEqual(JSON.parse(readFileSync(`${legacy}.v2`, "utf8")), { pid: newer, start: "ps-utc:Mon Oct 12 11:00:00 2026", seq: 3 }, "the number lives in the sibling");
    writeFileSync(legacy, JSON.stringify({ pid: 4_000_006, start: null })); // An older build's generation records its successor.
    recordMcpGeneration(home, original, { pid: 4_000_007, start: null, seq: 2 });
    assert.equal(recorded().pid, 4_000_007, "a number that no longer names the recorded generation never blocks the write");
    recordMcpGeneration(home, original, { pid: 4_000_005, start: null, seq: 4 });
    assert.equal(recorded().pid, 4_000_005, "a higher number is recorded");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// T1008: generation N's spawn event is held (a seam in this test's preload, no host load) while N+1 hands over to N+2. N+1's record
// write must land over N's record, and N's late write must then be skipped, so the original proxy follows N+2 rather than the exited
// N+1. Connection claims are unknown here so N+1 can serve while N, whose spawn handler would release its claim, is still held.
test("a held spawn event of one generation never points the proxy at an exited later generation", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-held-spawn-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");
  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "held-spawn-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const held = join(root, "held-child"), release = join(root, "release"), polls = join(root, "proxy-polls"), preload = join(root, "preload.mjs");
  writeFileSync(preload, `
    import cp from "node:child_process";
    import { existsSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    process.execve = undefined;
    const { connectionSeams } = await import(${JSON.stringify(new URL(`file://${join(install, "dist/mcp-lifecycle.js")}`).href)});
    connectionSeams.endpoint = () => null;
    if (!process.env.MBX_MCP_REEXEC) {
      // Count the lifecycle polls the proxy completes; a poll that closes the transport exits before it is counted.
      const every = globalThis.setInterval; let completed = 0;
      globalThis.setInterval = function (fn, ms, ...rest) {
        if (ms !== 2000 || !String(fn).includes("MBX_MCP_ORIGINAL_PID")) return every.call(this, fn, ms, ...rest);
        return every.call(this, (...args) => { fn(...args); writeFileSync(${JSON.stringify(polls)}, String(++completed)); }, ms, ...rest);
      };
    } else if (process.ppid === Number(process.env.MBX_MCP_ORIGINAL_PID)) {
      // Generation N (the proxy's own child): its replacement's spawn event reaches the handler only once the test releases it.
      const spawn = cp.spawn;
      cp.spawn = function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (!options?.env?.MBX_MCP_REEXEC) return child;
        const once = child.once.bind(child);
        child.once = (event, fn) => event !== "spawn" ? once(event, fn) : once(event, (...a) => {
          writeFileSync(${JSON.stringify(held)}, String(child.pid));
          const wait = setInterval(() => { if (existsSync(${JSON.stringify(release)})) { clearInterval(wait); fn(...a); } }, 25);
        });
        return child;
      };
      syncBuiltinESMExports();
    }`);
  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "held-spawn-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  for (const key of ["AGENTMBX_DEV", "MBX_MCP_REEXEC", "MBX_MCP_REEXEC_BUILD", "MBX_MCP_DETACHED", "MBX_MCP_PROVIDER_PID"]) delete env[key];
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`;
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  const proxy = transport.pid!, record = join(home, "mcp-generation", String(proxy));
  const followed = () => { try { return JSON.parse(readFileSync(record, "utf8")).pid as number; } catch { return null; } };
  const until = async (label: string, done: () => boolean) => {
    for (let t = Date.now(); Date.now() - t < 20_000 && !done();) await new Promise(r => setTimeout(r, 25));
    assert.ok(done(), `${label} (stderr: ${stderrLines.join(" | ")})`);
  };
  const deploy = async (build: number) => {
    appendFileSync(join(install, "dist/cli.js"), `\n// deployed build ${build}\n`);
    await client.callTool({ name: "mbx_whoami", arguments: {} }); // Served on the old build; the handover follows it.
  };
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "held-spawn-reader", role: "builder" } })).isError, true);

  await deploy(1); // The proxy hands over to N.
  await until("the proxy must record generation N", () => followed() !== null && followed() !== proxy);
  const n = followed()!;
  await client.listTools(); // N serves.
  await deploy(2); // N spawns N+1; N's spawn event is held.
  await until("N's spawn event must be held", () => existsSync(held));
  const n1 = Number(readFileSync(held, "utf8"));
  await client.listTools(); // N paused its input, so N+1 answers.
  await deploy(3); // N+1 hands over to N+2 and exits.
  await until("N+1 must exit after handing over", () => !alive(n1)); // It exits from its spawn handler, after its record write.
  writeFileSync(release, ""); // N's late spawn event: its write must not point the proxy back at the exited N+1.
  await until("N must exit once its spawn event is handled", () => !alive(n));
  const completed = () => existsSync(polls) ? Number(readFileSync(polls, "utf8")) : 0, before = completed();
  // Three polls: the proxy's first sighting of a birthless generation gets one poll of grace before a gone one closes it.
  await until("the proxy must complete three polls or close", () => completed() >= before + 3 || !alive(proxy));
  assert.ok(alive(proxy), `the proxy must keep the transport open (followed ${followed()}, N ${n}, N+1 ${n1}; stderr: ${stderrLines.join(" | ")})`);
  const n2 = followed()!;
  assert.ok(n2 !== n && n2 !== n1 && alive(n2), "the proxy follows the live N+2");
  assert.ok((await client.listTools()).tools.length > 0, "the session stays connected");
});

// T1014: the spawn events of two consecutive generations, N and N+1, are held (a seam in this test's preload, no host load) while
// N+2 hands over to N+3. N+2's write must land over N's record, and the two late writes, N+1's (naming the exited N+2) then N's
// (naming the exited N+1), must both be skipped, so the original proxy follows N+3. Under T1008's pid allow-list N+2's write was
// skipped and N+1's late write pointed the proxy at the exited N+2, which closed the transport.
test("two held spawn events of consecutive generations never point the proxy at an exited generation", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-held-spawns-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");
  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "held-spawns-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const slot = (k: number) => join(root, `held-${k}`), release = (k: number) => join(root, `release-${k}`), polls = join(root, "proxy-polls");
  const preload = join(root, "preload.mjs");
  writeFileSync(preload, `
    import cp from "node:child_process";
    import { existsSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    process.execve = undefined;
    const { connectionSeams } = await import(${JSON.stringify(new URL(`file://${join(install, "dist/mcp-lifecycle.js")}`).href)});
    connectionSeams.endpoint = () => null;
    if (!process.env.MBX_MCP_REEXEC) {
      // Count the lifecycle polls the proxy completes; a poll that closes the transport exits before it is counted.
      const every = globalThis.setInterval; let completed = 0;
      globalThis.setInterval = function (fn, ms, ...rest) {
        if (ms !== 2000 || !String(fn).includes("MBX_MCP_ORIGINAL_PID")) return every.call(this, fn, ms, ...rest);
        return every.call(this, (...args) => { fn(...args); writeFileSync(${JSON.stringify(polls)}, String(++completed)); }, ms, ...rest);
      };
    } else {
      // The first two generations to spawn a replacement (N, then N+1) each claim a hold slot; their replacement's spawn event reaches
      // the handler only once the test releases that slot. Later generations spawn unheld.
      const spawn = cp.spawn;
      cp.spawn = function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (!options?.env?.MBX_MCP_REEXEC) return child;
        const k = [1, 2].find(k => { try { writeFileSync(${JSON.stringify(root)} + "/claim-" + k, "", { flag: "wx" }); return true; } catch { return false; } });
        if (!k) return child;
        const once = child.once.bind(child);
        child.once = (event, fn) => event !== "spawn" ? once(event, fn) : once(event, (...a) => {
          writeFileSync(${JSON.stringify(root)} + "/held-" + k, String(child.pid));
          const wait = setInterval(() => { if (existsSync(${JSON.stringify(root)} + "/release-" + k)) { clearInterval(wait); fn(...a); } }, 25);
        });
        return child;
      };
      syncBuiltinESMExports();
    }`);
  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "held-spawns-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  for (const key of ["AGENTMBX_DEV", "MBX_MCP_REEXEC", "MBX_MCP_REEXEC_BUILD", "MBX_MCP_DETACHED", "MBX_MCP_PROVIDER_PID", "MBX_MCP_GENERATION"]) delete env[key];
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`;
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  const proxy = transport.pid!, record = join(home, "mcp-generation", String(proxy));
  const followed = () => { try { return JSON.parse(readFileSync(record, "utf8")).pid as number; } catch { return null; } };
  const until = async (label: string, done: () => boolean) => {
    for (let t = Date.now(); Date.now() - t < 20_000 && !done();) await new Promise(r => setTimeout(r, 25));
    assert.ok(done(), `${label} (stderr: ${stderrLines.join(" | ")})`);
  };
  const deploy = async (build: number) => {
    appendFileSync(join(install, "dist/cli.js"), `\n// deployed build ${build}\n`);
    await client.callTool({ name: "mbx_whoami", arguments: {} }); // Served on the old build; the handover follows it.
  };
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "held-spawns-reader", role: "builder" } })).isError, true);

  await deploy(1); // The proxy hands over to N.
  await until("the proxy must record generation N", () => followed() !== null && followed() !== proxy);
  const n = followed()!;
  await client.listTools(); // N serves.
  await deploy(2); // N spawns N+1; N's spawn event is held.
  await until("N's spawn event must be held", () => existsSync(slot(1)));
  const n1 = Number(readFileSync(slot(1), "utf8"));
  await client.listTools(); // N paused its input, so N+1 answers.
  await deploy(3); // N+1 spawns N+2; N+1's spawn event is held too.
  await until("N+1's spawn event must be held", () => existsSync(slot(2)));
  const n2 = Number(readFileSync(slot(2), "utf8"));
  await client.listTools(); // N+2 answers.
  await deploy(4); // N+2 hands over to N+3 and exits.
  await until("N+2 must exit after handing over", () => !alive(n2)); // It exits from its spawn handler, after its record write.
  writeFileSync(release(2), ""); // N+1's late spawn event: its write must not point the proxy at the exited N+2.
  await until("N+1 must exit once its spawn event is handled", () => !alive(n1));
  writeFileSync(release(1), ""); // N's late spawn event: its write must not point the proxy at the exited N+1.
  await until("N must exit once its spawn event is handled", () => !alive(n));
  const completed = () => existsSync(polls) ? Number(readFileSync(polls, "utf8")) : 0, before = completed();
  // Three polls: the proxy's first sighting of a birthless generation gets one poll of grace before a gone one closes it.
  await until("the proxy must complete three polls or close", () => completed() >= before + 3 || !alive(proxy));
  assert.ok(alive(proxy), `the proxy must keep the transport open (followed ${followed()}, N ${n}, N+1 ${n1}, N+2 ${n2}; stderr: ${stderrLines.join(" | ")})`);
  const n3 = followed()!;
  assert.ok(![n, n1, n2].includes(n3) && alive(n3), "the proxy follows the live N+3");
  assert.ok((await client.listTools()).tools.length > 0, "the session stays connected");
});

// T1014: a proxy killed before its dispose leaves its generation records behind; a later original reusing that pid must clear them
// before its first spawn. The preload seeds such a stale pair (a numbered record of a dead generation) under the original's own pid.
// Kept, it would skip the first generation's seq-1 write, and the proxy would follow the dead generation and close on its first reload.
test("a stale generation record under a reused original pid never closes the session on its first reload", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-stale-generation-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");
  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "stale-generation-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const polls = join(root, "proxy-polls"), preload = join(root, "preload.mjs"), dead = 2 ** 31 - 2, start = "ps-utc:Mon Oct 12 11:00:00 2026";
  assert.equal(alive(dead), false);
  writeFileSync(preload, `
    import { mkdirSync, writeFileSync } from "node:fs";
    process.execve = undefined;
    const { connectionSeams } = await import(${JSON.stringify(new URL(`file://${join(install, "dist/mcp-lifecycle.js")}`).href)});
    connectionSeams.endpoint = () => null;
    if (!process.env.MBX_MCP_REEXEC) {
      const dir = ${JSON.stringify(join(home, "mcp-generation"))}, stale = { pid: ${dead}, start: ${JSON.stringify(start)} };
      mkdirSync(dir, { recursive: true });
      writeFileSync(dir + "/" + process.pid, JSON.stringify(stale));
      writeFileSync(dir + "/" + process.pid + ".v2", JSON.stringify({ ...stale, seq: 99 }));
      // Count the lifecycle polls the proxy completes; a poll that closes the transport exits before it is counted.
      const every = globalThis.setInterval; let completed = 0;
      globalThis.setInterval = function (fn, ms, ...rest) {
        if (ms !== 2000 || !String(fn).includes("MBX_MCP_ORIGINAL_PID")) return every.call(this, fn, ms, ...rest);
        return every.call(this, (...args) => { fn(...args); writeFileSync(${JSON.stringify(polls)}, String(++completed)); }, ms, ...rest);
      };
    }`);
  const env: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "stale-generation-reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  for (const key of ["AGENTMBX_DEV", "MBX_MCP_REEXEC", "MBX_MCP_REEXEC_BUILD", "MBX_MCP_DETACHED", "MBX_MCP_PROVIDER_PID", "MBX_MCP_GENERATION"]) delete env[key];
  env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`;
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env: env as Record<string, string>, stderr: "pipe" });
  const stderrLines: string[] = [];
  (transport as unknown as { stderr: { on: (ev: string, cb: (d: unknown) => void) => void } }).stderr.on("data", d => stderrLines.push(String(d)));
  await client.connect(transport);
  const proxy = transport.pid!, record = join(home, "mcp-generation", String(proxy));
  const followed = () => { try { return JSON.parse(readFileSync(record, "utf8")).pid as number; } catch { return null; } };
  const completed = () => existsSync(polls) ? Number(readFileSync(polls, "utf8")) : 0;
  const until = async (label: string, done: () => boolean) => {
    for (let t = Date.now(); Date.now() - t < 20_000 && !done();) await new Promise(r => setTimeout(r, 25));
    assert.ok(done(), `${label} (stderr: ${stderrLines.join(" | ")})`);
  };
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: { name: "stale-generation-reader", role: "builder" } })).isError, true);
  assert.equal(followed(), dead, "the preload seeded the stale record");
  appendFileSync(join(install, "dist/cli.js"), "\n// deployed build 1\n");
  await client.callTool({ name: "mbx_whoami", arguments: {} }); // The proxy hands over to N.
  await until("the proxy must spawn N", () => existsSync(`${record}.v2`) && JSON.parse(readFileSync(`${record}.v2`, "utf8")).seq === 1 || !alive(proxy));
  const before = completed();
  await until("the proxy must complete three polls or close", () => completed() >= before + 3 || !alive(proxy));
  assert.ok(alive(proxy), `the proxy must keep the transport open (followed ${followed()}; stderr: ${stderrLines.join(" | ")})`);
  const n = followed()!;
  assert.ok(n !== dead && n !== proxy && alive(n), "the proxy follows the live N");
  assert.ok((await client.listTools()).tools.length > 0, "the session stays connected");
});
