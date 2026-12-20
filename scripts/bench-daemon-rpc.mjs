#!/usr/bin/env node
// T929: p50/p95 of a verb over the daemon's MBXRPC1 socket against the same verb as a CLI spawn, on a throwaway MBX_HOME.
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
const cleanup = () => { daemon.kill(); rmSync(root, { recursive: true, force: true }); };
await new Promise((res) => daemon.stdout.once("data", res));

const sock = join(home, "mcp.sock");
const rpc = (verb, args = {}) => new Promise((res, rej) => {
  const c = createConnection(sock); let out = "";
  c.on("data", (d) => { out += d; }); c.on("end", () => { const r = JSON.parse(Buffer.from(out, "base64").toString("utf8")); r.ok ? res(r) : rej(new Error(`${verb}: ${JSON.stringify(r.error)}`)); }); c.on("error", rej);
  c.end(`MBXRPC1 ${Buffer.from(JSON.stringify({ v: 1, id: 1, verb, args, deadline_ms: 8000 })).toString("base64")}\n`);
});
const run = promisify(execFile), bin = resolve("bin/agentmbx.js");
const cli = (args) => run(process.execPath, [bin, ...args], { env }).catch((e) => e);
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
const time = async (fn) => { const xs = []; await fn(); for (let i = 0; i < runs; i++) { const t = performance.now(); await fn(); xs.push(performance.now() - t); } return xs; };

const cases = [
  ["version", () => rpc("version"), () => cli(["--version"])],
  ["identity.list", () => rpc("identity.list", { all: true }), () => cli(["identity", "list", "--all", "--json"])],
  ["agents", () => rpc("agents"), () => cli(["agents"])],
  ["status (caller pid via peer credentials)", () => rpc("status", { cli: "claude" }), () => cli(["status", "--cli", "claude", "--json", "--schema", "mbx.status/v1"])],
];
try {
  console.log(`| verb | socket p50 | socket p95 | CLI p50 | CLI p95 |  (${runs} runs each, ms)`);
  console.log("|---|---|---|---|---|");
  for (const [name, viaSocket, viaCli] of cases) {
    const s = await time(viaSocket), c = await time(viaCli);
    console.log(`| ${name} | ${pct(s, 0.5).toFixed(1)} | ${pct(s, 0.95).toFixed(1)} | ${pct(c, 0.5).toFixed(1)} | ${pct(c, 0.95).toFixed(1)} |`);
  }
} finally { cleanup(); }
