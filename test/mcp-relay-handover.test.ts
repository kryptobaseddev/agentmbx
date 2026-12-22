// T930: an in-process MCP server moves onto the daemon relay at an idle point, keeping its pid, stdio, identity and tools.
// Fixtures as in mcp-relay-daemon.test.ts: the test process plays the daemon (startMcpRelay) on an isolated temp home.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { mcpRelayCheck } from "../src/mcp-lifecycle.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { handoverCheckMs, handoverPlan, probeRelay, readHandoverNote } from "../src/mcp-handover.ts";
import { procSeams } from "../src/proc.ts";

const darwin = { skip: process.platform !== "darwin" }; // the relay's peer check reads lsof's macOS unix-socket output
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await sleep(50); return ok(); };
const ps = (pid: number) => String(execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,rss=,comm="])).split("\n").map(l => l.trim().split(/\s+/))
  .filter(f => Number(f[0]) === pid || Number(f[1]) === pid).map(f => ({ pid: Number(f[0]), rssKiB: Number(f[2]), comm: f.slice(3).join(" ") }));
const self = (pid: number) => ps(pid).find(x => x.pid === pid);
/** How many responses on a raw stdout carry this id: each request must be answered exactly once. */
const answers = (out: string, id: number) => out.split("\n").filter(l => { try { const m = JSON.parse(l); return m.id === id && !("method" in m); } catch { return false; } }).length;
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } }) + "\n";

function fixture(t: { after(fn: () => unknown): void }, extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "mbx-handover-")), home = join(root, "mail"), launcher = join(root, ".local/share/agentmbx/bin/agentmbx");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  const node = new MbxNode(home, { host: "alpha" });
  const env = { ...process.env, HOME: root, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "mover", MBX_CLI: "claude", MBX_NO_DESKTOP: "1",
    MBX_MCP_HANDOVER_CHECK_MS: "1000", AGENTMBX_DEV: "1", ...extra } as Record<string, string>;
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
  const answered = (id: number) => answers(out, id) > 0;
  const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
  assert.ok(await until(() => answered(1)));
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } });
  assert.ok(await until(() => answered(2)));
  // The relay is up and the server is idle, but MBX_MCP_RELAY=0 opts it out.
  await sleep(1000);
  assert.equal(f.relay()!.sessions.size, 0, "MBX_MCP_RELAY=0 never hands over");
  // The note is written by the server's handover check on its own interval: wait for it (a slow runner lags), then read it.
  const offNote = () => readHandoverNote(f.home, child.pid!)?.reason ?? "";
  assert.ok(await until(() => offNote() !== "", 5_000), "the relay-off note is written");
  assert.match(offNote(), /relay off \(MBX_MCP_RELAY=0\)/);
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
  await sleep(2500); // more than two handover checks (the interval floor is 1 s)
  assert.equal(f.relay()!.sessions.size, 0, "a request in flight defers the handover");
  assert.match(self(live.pid!)!.comm, /node/);
  write(call.slice(20) + "\n");
  assert.ok(await until(() => answered(7)), "the request in flight is answered by the in-process server");
  assert.match(out, /mover/);
  assert.ok(await until(() => f.relay()!.sessions.size === 1), "then the idle server hands over");
  assert.ok(f.relay()!.sessions.has(live.pid!), "same pid");
  write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } }) + "\n");
  assert.ok(await until(() => answered(8)), "the relayed session answers on the same stdio");
  await sleep(300);
  assert.deepEqual([answers(out, 1), answers(out, 7), answers(out, 8)], [1, 1, 1], "each request answered exactly once");
});

// Reviewer repro on #521: a request read in the same chunk as initialized and already dispatched, held after `ready` by a
// controlled promise (a preload sets the test seam; SIGUSR2 releases it), must hold the handover until its answer is written.
// early=true: tools/list arrives in the same write as initialized, before configureMcp finishes; early=false: after a whoami.
for (const early of [true, false]) test(`a request held after dispatch defers the handover and is answered exactly once, early=${early}`, darwin, async (t) => {
  const f = fixture(t);
  const preload = join(f.home, "..", "hold-list.mjs");
  writeFileSync(preload, `import { mcpTestSeams } from ${JSON.stringify(pathToFileURL(resolve("src/mcp.ts")).href)};
let release; const held = new Promise(r => { release = r; });
process.on("SIGUSR2", () => release());
mcpTestSeams.beforeList = async () => { process.stderr.write("HOLD-LIST\\n"); await held; };
`);
  const live = spawn(process.execPath, [resolve("bin/agentmbx.js"), "mcp"], { env: { ...f.env, NODE_OPTIONS: `--import=${preload}` }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { live.stdin.end(); });
  let out = "", err = "";
  live.stdout.on("data", d => { out += d; });
  live.stderr.on("data", d => { err += d; });
  live.stdin.write(INIT);
  assert.ok(await until(() => answers(out, 1) === 1), `initialize answered: ${err}`);
  const line = (m: object) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n";
  const initialized = line({ method: "notifications/initialized" }), list = line({ id: 7, method: "tools/list", params: {} });
  if (early) live.stdin.write(initialized + list);
  else {
    live.stdin.write(initialized + line({ id: 2, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } }));
    assert.ok(await until(() => answers(out, 2) === 1));
    live.stdin.write(list);
  }
  assert.ok(await until(() => err.includes("HOLD-LIST")), "tools/list was dispatched and is held");
  f.startRelay();
  await sleep(3000); // three handover checks with the relay reachable
  assert.equal(f.relay()!.sessions.size, 0, "a dispatched, unanswered request defers the handover");
  assert.match(self(live.pid!)!.comm, /node/);
  assert.equal(answers(out, 7), 0);
  live.kill("SIGUSR2"); // the fixture's own child: releases the held handler
  assert.ok(await until(() => answers(out, 7) === 1), "the held tools/list is answered");
  assert.ok(await until(() => f.relay()!.sessions.has(live.pid!)), "then the idle server hands over, same pid");
  live.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mbx_whoami", arguments: {} } }) + "\n");
  assert.ok(await until(() => answers(out, 8) === 1), "the relayed session answers");
  await sleep(300);
  assert.deepEqual([answers(out, 1), answers(out, 7), answers(out, 8)], [1, 1, 1]);
  if (!early) assert.equal(answers(out, 2), 1);
  const listed = out.split("\n").filter(l => l.includes('"id":7')).map(l => JSON.parse(l));
  assert.ok(listed.length === 1 && listed[0].result.tools.length > 10, "one full tools/list response");
});

test("MBX_MCP_HANDOVER_CHECK_MS is bounded: default for unset or NaN, at least 1 s, at most setInterval's 2^31-1 ms", () => {
  for (const v of [undefined, "", "  ", "abc", "NaN"]) assert.equal(handoverCheckMs(v), 120_000, String(v));
  for (const v of ["0", "1", "-5", "200", "999.9", "-Infinity"]) assert.equal(handoverCheckMs(v), 1000, v);
  assert.equal(handoverCheckMs("1500.7"), 1500);
  for (const v of ["2147483648", "1e300", "Infinity"]) assert.equal(handoverCheckMs(v), 2 ** 31 - 1, v);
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
