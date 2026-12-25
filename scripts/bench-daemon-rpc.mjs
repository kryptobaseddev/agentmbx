#!/usr/bin/env node
// T929: p50/p95 of a verb over the daemon's MBXRPC1 socket against the same verb as a CLI spawn, on a throwaway MBX_HOME.
// T935: "socket" opens a connection per request (lsof every time); "persistent" sends every request on one connection, whose
// first (warm-up) request pays the peer lookup.
// usage: node scripts/bench-daemon-rpc.mjs [runs=30]   (macOS: the daemon's control socket and its peer check need lsof)
// The "daemon" is a child process running startMcpRelay on the throwaway store; this process is the caller (CLEO's place).
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const runs = Number(process.argv[2] ?? 30);
const root = mkdtempSync(join(tmpdir(), "mbx-rpc-bench-")), home = join(root, "mail");
const env = { ...process.env, MBX_HOME: home, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), XDG_DATA_HOME: join(root, "xdg"), MBX_NO_DESKTOP: "1" };
const src = resolve("src");
writeFileSync(join(root, "daemon.mjs"), `
const { MbxNode } = await import(${JSON.stringify(join(src, "node.ts"))});
const { startMcpRelay } = await import(${JSON.stringify(join(src, "mcp-relay.ts"))});
const node = new MbxNode(process.env.MBX_HOME, { host: "bench" });
node.registerAgent("peer");
startMcpRelay(node);
setTimeout(() => process.stdout.write("ready\\n"), 300);
setInterval(() => {}, 1 << 30);`);
const daemon = spawn(process.execPath, [join(root, "daemon.mjs")], { env, stdio: ["ignore", "pipe", "inherit"] });
let mcp;
const cleanup = async () => { await mcp?.close().catch(() => {}); daemon.kill(); rmSync(root, { recursive: true, force: true }); };
await new Promise((res) => daemon.stdout.once("data", res));

// A leased session owned by this process (CLEO's place): its MCP server runs in the daemon behind the launcher's shim.
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
const { launcherScript } = await import(join(src, "launcher.ts"));
writeFileSync(join(root, "agentmbx"), launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
mcp = new Client({ name: "bench", version: "1" });
await mcp.connect(new StdioClientTransport({ command: "/bin/sh", args: [join(root, "agentmbx"), "mcp"], stderr: "ignore",
  env: { ...env, MBX_MCP_RELAY: "1", MBX_AGENT: "bencher", MBX_CLI: "claude" } }));
await mcp.callTool({ name: "mbx_whoami", arguments: {} });
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true });
const sid = db.prepare("SELECT session_id FROM identity_leases WHERE name='bencher' AND released_at IS NULL").get()?.session_id;
db.close();
if (!sid) throw new Error("the bench session holds no lease");
const sock = join(home, "mcp.sock");
const rpc = (verb, args = {}) => new Promise((res, rej) => {
  const c = createConnection(sock); let out = "";
  c.on("data", (d) => { out += d; }); c.on("end", () => { const r = JSON.parse(Buffer.from(out, "base64").toString("utf8")); r.ok ? res(r) : rej(new Error(`${verb}: ${JSON.stringify(r.error)}`)); }); c.on("error", rej);
  c.end(`MBXRPC1 ${Buffer.from(JSON.stringify({ v: 1, id: 1, verb, args, deadline_ms: 8000 })).toString("base64")}\n`);
});
/** One connection for many requests: answers are matched by id. */
const connect = () => {
  const c = createConnection(sock), waiting = new Map(); let buf = "", seq = 0;
  c.on("data", (d) => {
    buf += d;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const r = JSON.parse(Buffer.from(buf.slice(0, nl), "base64").toString("utf8")); buf = buf.slice(nl + 1);
      const w = waiting.get(r.id); waiting.delete(r.id); r.ok ? w.res(r) : w.rej(new Error(`${w.verb}: ${JSON.stringify(r.error)}`));
    }
  });
  return {
    call: (verb, args = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej, verb }); c.write(`MBXRPC1 ${Buffer.from(JSON.stringify({ v: 1, id, verb, args, deadline_ms: 8000 })).toString("base64")}\n`); }),
    close: () => c.end(),
  };
};
const run = promisify(execFile), bin = resolve("bin/agentmbx.js");
const cli = (args) => run(process.execPath, [bin, ...args], { env });
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const time = async (fn) => { const xs = []; await fn(); for (let i = 0; i < runs; i++) { const t = performance.now(); await fn(); xs.push(performance.now() - t); } return xs; };

const send = { as: "bencher", cli: "claude", session: sid, to: "peer", subject: "bench", body: "x" };
const cases = [ // [name, verb, args, CLI argv]
  ["version", "version", {}, ["--version"]],
  ["identity.list", "identity.list", { all: true }, ["identity", "list", "--all", "--json"]],
  ["agents", "agents", {}, ["agents"]],
  ["status (caller pid via peer credentials)", "status", { cli: "claude" }, ["status", "--cli", "claude", "--json", "--schema", "mbx.status/v1"]],
  ["inbox (leased)", "inbox", { as: "bencher", cli: "claude", session: sid }, ["inbox", "--as", "bencher", "--cli", "claude", "--session", sid, "--json"]],
  ["send (leased)", "send", send, ["send", "--as", "bencher", "--cli", "claude", "--session", sid, "--to", "peer", "--subject", "bench", "-m", "x", "--json"]],
];
try {
  console.log(`| verb | socket p50 | socket p95 | persistent p50 | persistent p95 | CLI p50 | CLI p95 |  (${runs} runs each, ms)`);
  console.log("|---|---|---|---|---|---|---|");
  for (const [name, verb, args, argv] of cases) {
    const s = await time(() => rpc(verb, args)), conn = connect(), p = await time(() => conn.call(verb, args)), c = await time(() => cli(argv));
    conn.close();
    const f = (xs) => `${pct(xs, 0.5).toFixed(1)} | ${pct(xs, 0.95).toFixed(1)}`;
    console.log(`| ${name} | ${f(s)} | ${f(p)} | ${f(c)} |`);
  }
} finally { await cleanup(); }
