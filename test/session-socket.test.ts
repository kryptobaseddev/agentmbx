// T202: a plainly started Claude session is woken through its inbox socket by its own mbx MCP server (no flags, no cron).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { socketPush } from "../src/mcp.ts";
import { dispatchWakes } from "../src/wake.ts";
import { delegateWake } from "./helpers/wake-lease.ts";
import { sendLeased } from "./helpers/leased-send.ts";

/** A stand-in for Claude Code's session inbox socket that records each NDJSON line it receives. */
async function fakeInbox(t: { after: (fn: () => unknown) => void }, name = "inbox.sock") {
  const dir = mkdtempSync(join(tmpdir(), "mbx-sock-")), path = join(dir, name), lines: Record<string, unknown>[] = [];
  const server: Server = createServer((c) => { let buf = ""; c.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } }); });
  await new Promise<void>((r) => server.listen(path, r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { path, lines };
}

test("socketPush sends the auth line, then the hint as a user message", async (t) => {
  const inbox = await fakeInbox(t);
  await socketPush("[mbx] 1 new message(s)", { CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "tok" });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(inbox.lines, [{ type: "auth", token: "tok" }, { type: "user", message: { role: "user", content: "[mbx] 1 new message(s)" } }]);
  await assert.rejects(socketPush("x", { CLAUDE_CODE_MESSAGING_SOCKET: join(tmpdir(), "missing-mbx.sock") }), "a missing socket is an error, so the budget is refunded");
});

test("a plain Claude session gets a no-body wake through its socket and the daemon defers to it", async (t) => {
  const inbox = await fakeInbox(t, `${process.pid}.sock`); // owned by this server's parent, as Claude Code names it
  const home = mkdtempSync(join(tmpdir(), "mbx-sock-mcp-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "socket-wake-test", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../bin/agentmbx.js"), "mcp"],
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1",
      CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "session-token" } as Record<string, string> }));
  const who = (await c.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { delivery: string };
  assert.match(who.delivery, /^push/, "the session reports push delivery, not 'no push'");
  delegateWake(n, "worker");
  const m = sendLeased(n, { from: "boss", to: ["worker"], subject: "please review", body: "secret body", kind: "request" }).envelope;
  assert.deepEqual(await dispatchWakes(n), [], "the daemon leaves this session to its own MCP server");
  for (let i = 0; i < 40 && inbox.lines.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(inbox.lines[0], { type: "auth", token: "session-token" });
  const hint = (inbox.lines[1] as { message: { content: string } }).message.content;
  assert.match(hint, /^\[mbx\] 1 new: /);
  assert.ok(hint.includes(m.id) && !hint.includes("secret body"), "ids, never bodies");
  // the server records the delivery and audit right after the push resolves, a moment after the socket saw the lines
  const state = () => (n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=?").get(m.id) as { state: string }).state;
  for (let i = 0; i < 40 && state() !== "notified"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(state(), "notified");
  assert.ok(n.store.db.prepare("SELECT 1 FROM audit WHERE event='wake.attempt' AND detail LIKE '%session socket%'").get());
});

test("a server whose parent does not own the inherited socket never pushes into that session", async (t) => {
  const inbox = await fakeInbox(t, "999999.sock"); // some other session's socket, inherited through the environment
  const home = mkdtempSync(join(tmpdir(), "mbx-sock-foreign-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "socket-foreign-test", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../bin/agentmbx.js"), "mcp"],
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1",
      CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "other-token" } as Record<string, string> }));
  const who = (await c.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { delivery: string };
  assert.match(who.delivery, /^no push/);
  delegateWake(n, "worker");
  sendLeased(n, { from: "boss", to: ["worker"], subject: "s", body: "b", kind: "request" });
  await new Promise((r) => setTimeout(r, 2_000));
  assert.deepEqual(inbox.lines, [], "nothing reaches a socket this server's parent does not own");
});

test("T949: a send wakes the session from its commit, not the poll; a second send in the window stays batched", async (t) => {
  const inbox = await fakeInbox(t, `${process.pid}.sock`);
  const home = mkdtempSync(join(tmpdir(), "mbx-sock-event-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "socket-event-test", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../bin/agentmbx.js"), "mcp"],
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1",
      MBX_PUSH_POLL_MS: "3600000", // the fallback poll never runs inside this test
      CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "session-token" } as Record<string, string> }));
  await c.callTool({ name: "mbx_whoami", arguments: {} });
  delegateWake(n, "worker");
  // the bound session's pass subscribes to its mailbox's bump file
  for (let i = 0; i < 50 && !existsSync(join(home, "wake-bump", "worker")); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(join(home, "wake-bump", "worker")), "the session watches its mailbox");
  await new Promise((r) => setTimeout(r, 200));
  const t0 = performance.now();
  sendLeased(n, { from: "boss", to: ["worker"], subject: "now", body: "b", kind: "request" });
  for (let i = 0; i < 200 && inbox.lines.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  const ms = performance.now() - t0;
  assert.equal(inbox.lines.length, 2, "the wake arrived");
  assert.ok(ms < 500, `the wake came from the send's commit (${ms.toFixed(0)} ms), not the 1 h poll or the 1.5 s retry pace`);
  // inside the 30 s window, more mail is not a second wake: it stays delivered for the window's end
  const second = sendLeased(n, { from: "boss", to: ["worker"], subject: "again", body: "b", kind: "request" }).envelope;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(inbox.lines.length, 2, "no second wake inside the batching window");
  assert.equal((n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=?").get(second.id) as { state: string }).state, "delivered");
});

test("T949: mail batched inside the 30 s window is pushed when the window ends, not on the next poll", async (t) => {
  const inbox = await fakeInbox(t, `${process.pid}.sock`);
  const home = mkdtempSync(join(tmpdir(), "mbx-sock-window-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "socket-window-test", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../bin/agentmbx.js"), "mcp"],
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1",
      MBX_PUSH_POLL_MS: "3600000", CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "session-token" } as Record<string, string> }));
  await c.callTool({ name: "mbx_whoami", arguments: {} });
  delegateWake(n, "worker");
  for (let i = 0; i < 50 && !existsSync(join(home, "wake-bump", "worker")); i++) await new Promise((r) => setTimeout(r, 100));
  // a wake 28.8 s ago: the window ends 1.2 s from now
  n.store.db.prepare("INSERT INTO wakes (agent,thread,at) VALUES (?,?,?)").run("worker", null, new Date(Date.now() - 28_800).toISOString());
  const t0 = performance.now();
  sendLeased(n, { from: "boss", to: ["worker"], subject: "batched", body: "b", kind: "request" });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(inbox.lines.length, 0, "inside the window the mail waits");
  for (let i = 0; i < 100 && inbox.lines.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  const ms = performance.now() - t0;
  assert.equal(inbox.lines.length, 2, "the window's end pushed it");
  assert.ok(ms > 1000 && ms < 2000, `pushed at the window's end (${ms.toFixed(0)} ms after the send), not on the 1 h poll`);
});
