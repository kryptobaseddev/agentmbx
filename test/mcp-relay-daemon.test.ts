// T836: a session's MCP server runs inside the daemon behind the launcher's shell shim (sh + nc).
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { procReadSeams } from "../src/proc.ts";
import { launcherScript } from "../src/launcher.ts";
import { mcpRelayCheck } from "../src/mcp-lifecycle.ts";
import { kernelPeer, parseRelayHeader, relaySessionPath, shimPeer, startMcpRelay } from "../src/mcp-relay.ts";

const children = (pid: number) => String(execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="])).split("\n")
  .map(l => l.trim().split(/\s+/)).filter(f => Number(f[1]) === pid).map(f => f.slice(2).join(" "));
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

test("parseRelayHeader reads the shim's line and refuses anything else", () => {
  const env = Buffer.from("A=1\0B=x=y\0").toString("base64"), cwd = Buffer.from("/p q").toString("base64");
  assert.deepEqual(parseRelayHeader(`MBXRELAY1 42 7 0 ${cwd} ${env}\n`), { pid: 42, ppid: 7, resumed: false, cwd: "/p q", env: { A: "1", B: "x=y" } });
  assert.equal(parseRelayHeader(`MBXRELAY1 42 7 3 ${cwd} ${env}`).resumed, true);
  for (const bad of ["", "MBXRELAY2 42 7 0 a b", `MBXRELAY1 1 7 0 ${cwd} ${env}`, `MBXRELAY1 42 7 0 ${cwd} ${env} extra`, "MBXRELAY1 4x 7 0 a b"])
    assert.throws(() => parseRelayHeader(bad), /bad relay header/);
});

test("T936: the relayed cwd is the exact directory, from old (pwd | base64) and new launchers", () => {
  const env = Buffer.from("A=1\0").toString("base64");
  for (const sent of ["/Users/me/project\n", "/Users/me/project"])
    assert.equal(parseRelayHeader(`MBXRELAY1 42 7 0 ${Buffer.from(sent).toString("base64")} ${env}\n`).cwd, "/Users/me/project");
});

// macOS only: the daemon proves each socket peer with lsof, whose unix-socket output differs on Linux (the relay is not started there).
test("the shim relays a session to the daemon, which serves it and survives a daemon restart", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-relayd-")), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  // T890: the launchd daemon's PATH has no /usr/sbin, where macOS keeps lsof; the peer check must still run.
  const path = process.env.PATH; process.env.PATH = "/usr/bin:/bin"; t.after(() => { process.env.PATH = path; });
  const node = new MbxNode(home, { host: "alpha" });
  node.registerAgent("peer");
  let relay = startMcpRelay(node);
  const client = new Client({ name: "relay-daemon-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "relayed", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  const transport = new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" });
  await client.connect(transport);
  const shim = transport.pid!;

  const tools = await client.listTools();
  assert.ok(tools.tools.some(x => x.name === "mbx_send") && tools.tools.length > 10);
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /relayed/);
  // The session process is the shell and nc, never a node: the server is this process's (the "daemon's").
  assert.deepEqual(children(shim).filter(c => /node/.test(c)), []);
  assert.ok(children(shim).some(c => /nc$/.test(c)), `shim children: ${children(shim)}`);
  assert.equal(relay.sessions.size, 1);
  assert.match(mcpRelayCheck(home).label, /^MCP sessions: 1 relayed through the daemon/);
  assert.equal(node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get()?.holder_pid, shim);
  // Nobody can take the live session over by registering its pid again.
  const hdr = `MBXRELAY1 ${shim} ${process.pid} 1 ${Buffer.from("/").toString("base64")} ${Buffer.from("MBX_AGENT=thief\0").toString("base64")}\n`;
  const refusal = await new Promise<string>((res, rej) => { const c = createConnection(join(home, "mcp.sock")); let out = "";
    c.on("data", d => { out += d; }); c.on("end", () => res(out)); c.on("error", rej); c.write(hdr); });
  assert.match(refusal, /^error session \d+ is already live/);
  // Nor can a process register as some other process: the connecting peer must be that shim or its nc.
  const other = spawn("/bin/sleep", ["30"]);
  t.after(() => other.kill());
  const forged = `MBXRELAY1 ${other.pid} ${process.pid} 0 ${Buffer.from("/").toString("base64")} ${Buffer.from("MBX_AGENT=thief\0").toString("base64")}\n`;
  const refused = await new Promise<string>((res, rej) => { const c = createConnection(join(home, "mcp.sock")); let out = "";
    c.on("data", d => { out += d; }); c.on("end", () => res(out)); c.on("error", rej); c.write(forged); });
  assert.match(refused, /^error the connecting process is not shim \d+/);
  assert.equal(relay.sessions.size, 1);
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /relayed/);
  const sent = await client.callTool({ name: "mbx_send", arguments: { to: ["peer"], subject: "via relay", body: "hello" } });
  assert.notEqual(sent.isError, true, text(sent));
  const backlog = async () => {
    const reply = await client.callTool({ name: "mbx_project", arguments: { view: "backlog" } });
    assert.notEqual(reply.isError, true, text(reply));
    return reply.structuredContent;
  };
  const beforeRestart = await backlog();
  assert.partialDeepStrictEqual(beforeRestart, { deliveries: 1 });

  // Daemon restart: the hosted server goes away, the shim's file stays, it registers with the next relay and resumes.
  relay.stop();
  assert.ok(existsSync(relaySessionPath(home, shim)), "a daemon stop keeps the session file");
  relay = startMcpRelay(node);
  for (let i = 0; i < 100 && relay.sessions.size === 0; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(relay.sessions.size, 1, "the shim registered again");
  const again = text(await client.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.match(again, /relayed/);
  assert.equal(node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get()?.holder_pid, shim,
    `the resumed session holds its name again: ${again}`);
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  assert.deepEqual(await backlog(), beforeRestart, "fresh relay worker preserves held project counts");
  // T909: a daemon restart on the same build announces the catalog, but the session already has it: no warning.
  await new Promise(r => setTimeout(r, 2100));
  const whoami = (await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { tool_list?: unknown };
  assert.equal(whoami.tool_list, undefined, `same-build restart is not a stale tool list: ${JSON.stringify(whoami.tool_list)}`);

  // The client closes: the daemon ends the session, removes its file, and the shim exits.
  await client.close();
  for (let i = 0; i < 100 && (relay.sessions.size || existsSync(relaySessionPath(home, shim))); i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(relay.sessions.size, 0);
  assert.equal(existsSync(relaySessionPath(home, shim)), false);
  assert.equal(node.store.db.prepare("SELECT 1 FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get(), undefined, "the lease is released");
});

test("T957: shimPeer accepts the shim's descendant holding the peer end and refuses any other pid", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-shimpeer-")), path = join(root, "s.sock");
  const got = new Promise<Socket>((res) => { const srv = createServer((c) => { c.pause(); res(c); }); srv.listen(path); t.after(() => { srv.close(); rmSync(root, { recursive: true, force: true }); }); });
  await new Promise(r => setTimeout(r, 50));
  // sh -> nc, as the shim's `nc -U "$_s"`: nc holds the peer end, its parent is the shim.
  const sh = spawn("/bin/sh", ["-c", `sleep 3 | nc -U '${path}'`], { stdio: "ignore" });
  const other = spawn("/bin/sleep", ["3"]);
  t.after(() => { sh.kill(); other.kill(); });
  const c = await got;
  assert.ok(await kernelPeer(c), "the kernel names the holder, so shimPeer does not fall back to lsof");
  assert.equal(await shimPeer(c, sh.pid!), true);
  assert.equal(await shimPeer(c, other.pid!), false);
  // A reborn holder: the holder's ps birth is not the kernel's, so the pid is not trusted even though it is the shim's child.
  const saved = procReadSeams.readAsync;
  procReadSeams.readAsync = async (pids) => new Map(pids.map(p => [p, { ppid: sh.pid!, start: "ps-utc:Mon Jan 1 00:00:00 2001" }]));
  try { assert.equal(await shimPeer(c, sh.pid!), false, "a birth mismatch is refused"); } finally { procReadSeams.readAsync = saved; }
  c.destroy();
});

test("T957: a registration's claimed parent is always checked, even when the shim's ps read fails", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-relayppid-")), home = join(root, "mail");
  const node = new MbxNode(home, { host: "alpha" });
  let relay = startMcpRelay(node);
  t.after(() => { relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  // A real shim-shaped peer (sh, its nc holds the connection) that names its own pid and a parent of its choosing.
  let failFor = 0;
  const register = (ppid: number | "real") => new Promise<string>((res) => {
    const env64 = Buffer.from("MBX_AGENT=thief\0").toString("base64"), cwd64 = Buffer.from("/").toString("base64");
    const sh = spawn("/bin/sh", ["-c", `printf 'MBXRELAY1 %s %s 0 %s %s\\n' "$$" "${ppid === "real" ? process.pid : ppid}" ${cwd64} ${env64} | nc -U '${join(home, "mcp.sock")}'`]);
    if (failFor === -1) failFor = sh.pid!;
    let answer = ""; sh.stdout.on("data", d => { answer += d; }); sh.on("close", () => res(answer));
  });
  assert.match(await register(1), /^error shim \d+ is not a live child of 1\n$/, "a parent mismatch is refused");
  // The shim's own ps -p read fails (unknown, as a timed-out ps): the full table decides, so a forged parent is still refused.
  const saved = procReadSeams.readAsync;
  procReadSeams.readAsync = async (pids, ms) => { const m = await saved(pids, ms); if (failFor > 0 && pids.includes(failFor)) m.set(failFor, null); return m; };
  try {
    failFor = -1;
    assert.match(await register(1), /^error shim \d+ is not a live child of 1\n$/, "a failed read never accepts a forged parent");
    assert.equal(relay.sessions.size, 0);
    // An unreadable table as well: refused, never skipped.
    relay.stop(); relay = startMcpRelay(node, { table: () => new Map() });
    for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
    failFor = -1;
    assert.match(await register("real"), /^error shim \d+ is not a live child of \d+\n$/, "no evidence of the parent: refused");
  } finally { procReadSeams.readAsync = saved; }
  assert.equal(relay.sessions.size, 0);
});

test("no daemon: the shim runs the in-process server", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-relayd-")), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  new MbxNode(home, { host: "alpha" }).close();
  const client = new Client({ name: "relay-fallback-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "local", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" }));
  assert.match(text(await client.callTool({ name: "mbx_whoami", arguments: {} })), /local/);
});
