// T930: an in-process MCP server moves onto the daemon relay at an idle point, keeping its pid, stdio, identity and tools.
// Fixtures as in mcp-relay-daemon.test.ts: the test process plays the daemon (startMcpRelay) on an isolated temp home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { mcpRelayCheck } from "../src/mcp-lifecycle.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { handoverPlan, probeRelay, readHandoverNote } from "../src/mcp-handover.ts";
import { procSeams } from "../src/proc.ts";

const darwin = { skip: process.platform !== "darwin" }; // the relay's peer check reads lsof's macOS unix-socket output
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await sleep(50); return ok(); };
const ps = (pid: number) => String(execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,rss=,comm="])).split("\n").map(l => l.trim().split(/\s+/))
  .filter(f => Number(f[0]) === pid || Number(f[1]) === pid).map(f => ({ pid: Number(f[0]), rssKiB: Number(f[2]), comm: f.slice(3).join(" ") }));
const self = (pid: number) => ps(pid).find(x => x.pid === pid);

function fixture(t: { after(fn: () => unknown): void }, extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "mbx-handover-")), home = join(root, "mail"), launcher = join(root, ".local/share/agentmbx/bin/agentmbx");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  const node = new MbxNode(home, { host: "alpha" });
  const env = { ...process.env, HOME: root, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "mover", MBX_CLI: "claude", MBX_NO_DESKTOP: "1",
    MBX_MCP_HANDOVER_CHECK_MS: "200", AGENTMBX_DEV: "1", ...extra } as Record<string, string>;
  for (const k of ["MBX_MCP_REEXEC", "MBX_MCP_REEXEC_BUILD", "MBX_MCP_DETACHED", "MBX_MCP_PROVIDER_PID", "MBX_MCP_ORIGINAL_PID", "MBX_MCP_HANDOVER_AT", "MBX_MCP_RELAY_REFUSED", "MBX_MCP_HANDOVER"]) delete env[k];
  let relay: ReturnType<typeof startMcpRelay> | undefined;
  t.after(() => { relay?.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { home, node, env, startRelay: () => relay = startMcpRelay(node), relay: () => relay };
}

/** doctor's in-process inventory, limited to the fixture's process: the machine's own MCP sessions are not this test's. */
function onlyPid(t: { after(fn: () => unknown): void }, pid: () => number) {
  const ps0 = procSeams.ps;
  procSeams.ps = (args, o) => { const out = ps0(args, o); return args.includes("pid=,ppid=,rss=,args=")
    ? out.split("\n").filter(l => Number(l.trim().split(/\s+/)[0]) === pid()).join("\n") + "\n" : out; };
  t.after(() => { procSeams.ps = ps0; });
}

test("an idle in-process server hands its transport to the relay shim: same pid, identity, lease and tools", darwin, async (t) => {
  const f = fixture(t);
  const client = new Client({ name: "handover-test", version: "1" });
  t.after(() => client.close().catch(() => {}));
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env: f.env, stderr: "ignore" });
  await client.connect(transport);
  const pid = transport.pid!;
  onlyPid(t, () => pid);
  const before = (await client.listTools()).tools.map(x => x.name).sort();
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /mover/);
  assert.match(self(pid)!.comm, /node/);
  const rssInProcess = self(pid)!.rssKiB;
  assert.match(mcpRelayCheck(f.home).label, /^MCP sessions: 0 relayed through the daemon, 1 in-process \(\d+ MiB RSS\)/);

  // No daemon yet: it keeps serving in-process and records why; doctor names it.
  assert.ok(await until(() => /daemon relay unreachable/.test(readHandoverNote(f.home, pid)?.reason ?? "")), "the unreachable relay is recorded");
  assert.match(mcpRelayCheck(f.home).fix ?? "", /still in-process: 1 × daemon relay unreachable/);
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /mover/);
  assert.match(self(pid)!.comm, /node/, "still the in-process server");

  // The daemon relay comes up: at the next idle point the same process becomes the shim.
  f.startRelay();
  assert.ok(await until(() => f.relay()!.sessions.size === 1), "the session moved onto the relay");
  assert.equal(transport.pid, pid);
  assert.ok(await until(() => ps(pid).some(x => /nc$/.test(x.comm))), `shim children: ${JSON.stringify(ps(pid))}`);
  assert.doesNotMatch(self(pid)!.comm, /node/, "the session process is no longer a node server");
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /mover/);
  assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(), before, "the same tool catalog");
  assert.equal(f.node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='mover' AND released_at IS NULL").get()?.holder_pid, pid);
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  assert.match(mcpRelayCheck(f.home).label, /^MCP sessions: 1 relayed through the daemon, 0 in-process \(0 MiB RSS\)/);
  assert.equal(readHandoverNote(f.home, pid), null, "no stale reason after the move");
  const rssShim = ps(pid).reduce((a, x) => a + x.rssKiB, 0);
  t.diagnostic(`per-session RSS: in-process ${(rssInProcess / 1024).toFixed(1)} MiB, relayed shim (sh + nc) ${(rssShim / 1024).toFixed(1)} MiB`);
  assert.ok(rssShim < rssInProcess, `${rssShim} KiB < ${rssInProcess} KiB`);
});

test("a request in flight defers the handover until it is answered", darwin, async (t) => {
  const f = fixture(t);
  f.startRelay();
  // Raw stdio, so the test controls exactly what is buffered in the server.
  const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "mcp"], { env: { ...f.env, MBX_MCP_RELAY: "0" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { child.stdin.end(); });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  const answered = (id: number) => out.split("\n").some(l => { try { return JSON.parse(l).id === id; } catch { return false; } });
  const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
  assert.ok(await until(() => answered(1)));
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } });
  assert.ok(await until(() => answered(2)));
  // The relay is up and the server is idle, but MBX_MCP_RELAY=0 opts it out.
  await sleep(1000);
  assert.equal(f.relay()!.sessions.size, 0, "MBX_MCP_RELAY=0 never hands over");
  assert.match(readHandoverNote(f.home, child.pid!)?.reason ?? "", /relay off \(MBX_MCP_RELAY=0\)/);
  child.stdin.end();

  const live = spawn(process.execPath, [resolve("bin/agentmbx.js"), "mcp"], { env: f.env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => { live.stdin.end(); });
  out = "";
  live.stdout.on("data", d => { out += d; });
  const write = (s: string) => live.stdin.write(s);
  write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } }) + "\n");
  assert.ok(await until(() => answered(1)));
  // Half a request, sent with initialized so the server is never idle before it: received, not yet answerable.
  const call = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } });
  write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n" + call.slice(0, 20));
  await sleep(1500);
  assert.equal(f.relay()!.sessions.size, 0, "a request in flight defers the handover");
  assert.match(self(live.pid!)!.comm, /node/);
  write(call.slice(20) + "\n");
  assert.ok(await until(() => answered(7)), "the request in flight is answered by the in-process server");
  assert.match(out, /mover/);
  assert.ok(await until(() => f.relay()!.sessions.size === 1), "then the idle server hands over");
  assert.ok(f.relay()!.sessions.has(live.pid!), "same pid");
  write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } }) + "\n");
  assert.ok(await until(() => answered(8)), "the relayed session answers on the same stdio");
});

test("handoverPlan and probeRelay name every reason to stay in-process", async () => {
  const launcher = "/bin/sh";
  assert.deepEqual(handoverPlan({ MBX_MCP_HANDOVER: "0" }, { launcher }), { blocked: "relay handover off (MBX_MCP_HANDOVER=0)" });
  assert.deepEqual(handoverPlan({ MBX_MCP_RELAY: "0" }, { launcher }), { blocked: "relay off (MBX_MCP_RELAY=0)" });
  assert.match((handoverPlan({}, { platform: "linux", launcher }) as { blocked: string }).blocked, /unset, off on linux/);
  assert.match((handoverPlan({ MBX_MCP_RELAY: "1" }, { execve: false, launcher }) as { blocked: string }).blocked, /no process.execve/);
  assert.match((handoverPlan({ MBX_MCP_RELAY: "1", PATH: "/bin" }, { execve: true, launcher: null }) as { blocked: string }).blocked, /no agentmbx launcher/);
  const fellBack = handoverPlan({ MBX_MCP_RELAY: "1", MBX_MCP_HANDOVER_AT: "1000", MBX_MCP_RELAY_REFUSED: "error shim 5 is not a live child of 4" }, { execve: true, launcher, now: 2000 });
  assert.match((fellBack as { blocked: string }).blocked, /fell back to in-process .*not a live child of 4; retrying after/);
  assert.match((handoverPlan({ MBX_MCP_RELAY: "1", PATH: "/nonexistent" }, { execve: true, launcher }) as { blocked: string }).blocked, /nc is not on PATH/);
  const bin = mkdtempSync(join(tmpdir(), "mbx-nc-"));
  writeFileSync(join(bin, "nc"), "#!/bin/sh\n", { mode: 0o755 });
  try { assert.deepEqual(handoverPlan({ MBX_MCP_RELAY: "1", PATH: bin }, { execve: true, launcher }), { launcher }); }
  finally { rmSync(bin, { recursive: true, force: true }); }
  assert.match(await probeRelay(join(tmpdir(), `mbx-no-relay-${process.pid}.sock`)) ?? "", /daemon relay unreachable .*ENOENT/);
});
