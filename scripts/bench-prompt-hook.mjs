#!/usr/bin/env node
// Benchmark: how long does `agentmbx hook prompt --cli claude` take with and without a held SQLite write lock?
// Usage: node scripts/bench-prompt-hook.mjs [--root <checkout under test>] [--label name] [--n 20] [--wide 100] [--hold-ms 8000] [--json out.json]
// Needs the dependencies of THIS checkout (it uses the MCP SDK client to create a real bound Claude session).
// The code under test is <root>/bin/agentmbx.js (compiled dist/ unless AGENTMBX_DEV=1 is set).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const root = resolve(arg("root", process.cwd())), label = arg("label", "run");
const N = Number(arg("n", 20)), WIDE = Number(arg("wide", 100)), HOLD = Number(arg("hold-ms", 8000));
const bin = join(root, "bin", "agentmbx.js");
const home = mkdtempSync(join(tmpdir(), "mbx-bench-"));
const baseEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated" };
const mcpEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "builder", MBX_CLI: "claude" };
const sid = "bench-hook-session";
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] : null; };
// Hooks that fail open on a deadline or a busy store (new behaviour) write one line to hook-skips.log; count the new ones per scenario.
let skipBase = 0;
const skipsSince = () => { let n = 0; try { n = readFileSync(join(home, "hook-skips.log"), "utf8").trim().split("\n").filter(Boolean).length; } catch { /* none */ } const d = n - skipBase; skipBase = n; return d; };
const stats = (rows) => ({ skipped_logged: skipsSince(), n: rows.length, p50: Math.round(pct(rows.map(r => r.ms), 50)), p99: Math.round(pct(rows.map(r => r.ms), 99)), max: Math.round(Math.max(...rows.map(r => r.ms))),
  exit0: rows.filter(r => r.code === 0).length, nonzero: rows.filter(r => r.code !== 0).length, withOutput: rows.filter(r => r.out.trim()).length });

const client = new Client({ name: "bench", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: mcpEnv }));
const who = await client.callTool({ name: "mbx_whoami", arguments: {} });
const agent = who.structuredContent.agent;
// Mail is written through the checkout's own library with a real leased sender (a CLI send from here would be taken for the session's own identity).
const { MbxNode } = await import(join(root, "src", "node.ts"));
const { IdentityLeases, inspectLeaseProcess } = await import(join(root, "src", "identity-leases.ts"));
const { fingerprint, generateKeyPair } = await import(join(root, "src", "crypto.ts"));
const sender = new MbxNode(home, { host: "bench" }); // opened after the MCP server has created the store
const send = (n) => { const name = "sender", leases = new IdentityLeases(sender.store), key = generateKeyPair();
  const claim = leases.claim(name, { pid: process.pid, start: inspectLeaseProcess(process.pid).start, keyFp: fingerprint(key.publicKey), cli: "test", sessionId: "sender-fixture" });
  try { leases.withHeld(name, claim.token, () => sender.send({ from: name, to: [agent], subject: "bench " + n, body: "body", kind: "request" })); } finally { leases.release(name, claim.token); } };
const hook = (event = "prompt", session = sid) => new Promise((done) => {
  const t0 = performance.now(), c = spawn(process.execPath, [bin, "hook", event, "--cli", "claude"], { env: baseEnv, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = ""; c.stdout.on("data", d => out += d); c.stderr.on("data", d => err += d);
  c.stdin.end(JSON.stringify({ session_id: session, cwd: process.cwd(), prompt: "hello" }));
  c.on("close", code => done({ ms: performance.now() - t0, code, out, err }));
});
const holder = () => { // a separate process that takes the write lock and holds it
  const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA busy_timeout=2000');d.exec('BEGIN IMMEDIATE');console.log('held');setTimeout(()=>{d.exec('COMMIT');process.exit(0)},Number(process.argv[2]));";
  const c = spawn(process.execPath, ["-e", code, join(home, "mbx.db"), String(HOLD)], { stdio: ["ignore", "pipe", "inherit"] });
  c.done = new Promise(r => c.on("close", r));
  return new Promise(r => c.stdout.once("data", () => r(c)));
};
const results = { label, root, node: process.version, cpus: (await import("node:os")).cpus().length, home: "tmp", scenarios: {} };
const first = await hook();  // warm (and shows the notice works)
results.firstPrompt = { code: first.code, out: first.out.slice(0, 160), err: first.err.slice(0, 160) };

// A. uncontended, sequential. Fresh unread mail before each call so every call has work to do.
const A = []; for (let i = 0; i < N; i++) { send(i); A.push(await hook()); }
results.scenarios.uncontended_sequential = stats(A);
results.scenarios.uncontended_sequential.notice_seen = A.filter(r => /unread/.test(r.out)).length;

// B. writer holds BEGIN IMMEDIATE for HOLD ms; N hooks run one after the other from the same session (as one busy session would).
{ const h = await holder(); const B = []; const end = Date.now() + HOLD - 500; for (let i = 0; i < N && Date.now() < end; i++) B.push(await hook()); results.scenarios.held_writer_sequential = stats(B); await h.done; }

// C. writer holds the lock; N concurrent hooks (N sessions prompting at once).
{ send("c"); const h = await holder(); const C = await Promise.all(Array.from({ length: N }, () => hook())); results.scenarios.held_writer_concurrent = stats(C); await h.done; }

// D. roughly 100 processes: WIDE concurrent hooks (prompt, post-tool, session-start mix) plus a held writer.
{ send("d"); const h = await holder(); const evs = ["prompt", "prompt", "post-tool", "session-start"];
  const D = await Promise.all(Array.from({ length: WIDE }, (_, i) => hook(evs[i % evs.length]))); results.scenarios["held_writer_" + WIDE + "_concurrent_mixed"] = stats(D);
  results.scenarios["held_writer_" + WIDE + "_concurrent_mixed"].by_event = Object.fromEntries(evs.filter((e, i, a) => a.indexOf(e) === i).map(e => [e, stats(D.filter((_, i) => evs[i % evs.length] === e))]));
  await h.done; }

// E. WIDE concurrent hooks, no writer held (the thundering herd on its own).
{ const E = await Promise.all(Array.from({ length: WIDE }, () => hook())); results.scenarios["uncontended_" + WIDE + "_concurrent"] = stats(E); }

sender.close(); await client.close(); rmSync(home, { recursive: true, force: true });
const out = JSON.stringify(results, null, 2); console.log(out);
if (arg("json")) writeFileSync(arg("json"), out + "\n");
process.exit(0);
