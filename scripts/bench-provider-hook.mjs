#!/usr/bin/env node
// T973 benchmark: Codex and Antigravity (agy) hooks through the launcher shim against a running relay, in a throwaway home.
// Usage: node scripts/bench-provider-hook.mjs [--n 30] [--json out.json]
// This process plays the provider: the MCP servers and the hooks are its children, as they are codex's or agy's. The relay runs
// in this process (this checkout's src/), the node fallback runs this checkout's bin/agentmbx.js (dist/ unless AGENTMBX_DEV=1).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg("n", 30)), root = resolve("."), bin = join(root, "bin", "agentmbx.js");
const home = mkdtempSync(join(tmpdir(), "mbx-bench-provider-"));
mkdirSync(join(home, ".cache"), { recursive: true });
const base = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
  MBX_HOME: home, MBX_NO_DESKTOP: "1", MBX_AGENT: "" };
for (const k of ["MBX_STOP_DIGEST", "MBX_SELF_WATCH", "MBX_KIMI_WATCH", "MBX_HOOK_FASTPATH", "ANTIGRAVITY_CONVERSATION_ID"]) delete base[k];
const { MbxNode } = await import(join(root, "src", "node.ts"));
const { startMcpRelay } = await import(join(root, "src", "mcp-relay.ts"));
const { launcherScript } = await import(join(root, "src", "launcher.ts"));
const { listIdentityControls } = await import(join(root, "src", "identity-control.ts"));
const n = new MbxNode(home, { host: "bench" });
const relay = startMcpRelay(n);
for (let i = 0; i < 100 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
const sh = join(home, "launcher.sh");
writeFileSync(sh, launcherScript({ node: process.execPath, entry: bin }, "darwin"));

const THREAD = "44444444-4444-4444-8444-444444444444", CONV = "2523428c-c095-4b50-be53-01962c4a71ba";
const codex = new Client({ name: "codex", version: "bench" }), agy = new Client({ name: "agy", version: "bench" });
await codex.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: { ...base, MBX_CLI: "codex" } }));
const reg = await codex.callTool({ name: "mbx_identity", arguments: { action: "register", name: "cx", role: "builder" }, _meta: { threadId: THREAD } });
if (reg.isError) throw new Error(JSON.stringify(reg));
await agy.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: { ...base, MBX_CLI: "agy" } }));
for (let i = 0; i < 100 && !listIdentityControls(n.store).some(d => d.cli === "agy"); i++) await new Promise(r => setTimeout(r, 50));
const claim = spawnSync(process.execPath, [bin, "identity", "claim", "ag", "--role", "builder", "--cli", "agy", "--session", CONV, "--json"],
  { encoding: "utf8", env: { ...base, ANTIGRAVITY_CONVERSATION_ID: CONV } });
if (claim.status !== 0) throw new Error(claim.stderr + claim.stdout);

const input = { codex: { session_id: THREAD, cwd: root, prompt: "hello" }, agy: { conversationId: CONV, workspacePaths: [root], terminationReason: "NO_TOOL_CALL" } };
const hook = (cli, event, via = "shim") => new Promise((done) => {
  const t0 = performance.now();
  const c = via === "shim" ? spawn("sh", [sh, "hook", event, "--cli", cli], { env: base }) : spawn(process.execPath, [bin, "hook", event, "--cli", cli], { env: base });
  let out = ""; c.stdout.on("data", d => out += d);
  c.on("close", code => done({ ms: performance.now() - t0, code, out }));
  c.stdin.end(JSON.stringify(input[cli]));
});
// The one-time entry through the node hook binds each session and takes its resume entry, then the steady state begins.
for (const cli of ["codex", "agy"]) for (let i = 0; i < 2; i++) await hook(cli, "prompt", "node");
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)] * 10) / 10; };
const results = { node: process.version, n: N, scenarios: {} };
for (const [cli, event] of [["codex", "prompt"], ["codex", "stop"], ["agy", "prompt"], ["agy", "post-tool"], ["agy", "stop"]]) {
  const rows = []; for (let i = 0; i < N; i++) rows.push(await hook(cli, event));
  results.scenarios[`${cli} ${event}`] = { p50: pct(rows.map(r => r.ms), 50), p95: pct(rows.map(r => r.ms), 95), nonzero: rows.filter(r => r.code !== 0).length, withOutput: rows.filter(r => r.out.trim()).length };
}
await codex.close(); await agy.close(); relay.stop(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const out = JSON.stringify(results, null, 2); console.log(out);
if (arg("json")) writeFileSync(arg("json"), out + "\n");
process.exit(0);
