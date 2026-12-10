#!/usr/bin/env node
// How much of the time do idle Claude-style MCP servers (channel push on) hold the store's write lock? Usage: node scripts/bench-mcp-writes.mjs --root <checkout> [--servers 8] [--seconds 8]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const root = resolve(arg("root", process.cwd())), K = Number(arg("servers", 8)), SECONDS = Number(arg("seconds", 8));
const home = mkdtempSync(join(tmpdir(), "mbx-mcpw-"));
const clients = [];
for (let i = 0; i < K; i++) {
  const c = new Client({ name: "w" + i, version: "1" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "bin", "agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "agent-" + i, MBX_CLI: "claude", MBX_CHANNEL: "1" } }));
  await c.callTool({ name: "mbx_whoami", arguments: {} });
  clients.push(c);
}
await new Promise(r => setTimeout(r, 2000)); // settle
// A probe that tries to take the write lock with no wait, as fast as it can: the share of attempts that find it held is the share of
// time the store is write-locked by the servers (PRAGMA data_version cannot see this: a no-op BEGIN IMMEDIATE ... COMMIT changes nothing).
const db = new DatabaseSync(join(home, "mbx.db"));
db.exec("PRAGMA busy_timeout=0");
let attempts = 0, held = 0; const end = Date.now() + SECONDS * 1000;
while (Date.now() < end) {
  attempts++;
  try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); } catch (e) { if (/locked|busy/i.test(String(e.message))) held++; else throw e; }
  await new Promise(r => setImmediate(r));
}
console.log(JSON.stringify({ root, servers: K, seconds: SECONDS, probes: attempts, foundWriteLockHeld: held, writeLockHeldPercent: +(100 * held / attempts).toFixed(2) }));
db.close(); await Promise.all(clients.map(c => c.close())); rmSync(home, { recursive: true, force: true }); process.exit(0);
