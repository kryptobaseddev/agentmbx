// T973: the daemon answers Codex prompt and stop and agy prompt, post-tool and stop through the launcher shim (sh + nc, no node
// start) with the node hook's own bytes. This test process plays the provider: the MCP servers and the hooks are its children.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { MbxNode } from "../src/node.ts";
import { listIdentityControls } from "../src/identity-control.ts";
import { providerHookAnswer, startMcpRelay } from "../src/mcp-relay.ts";
import { launcherScript } from "../src/launcher.ts";
import { AGY_WATCHER_INSTRUCTION } from "../src/agy-hook.ts";
import { sendLeased } from "./helpers/leased-send.ts";

const bin = resolve("bin/agentmbx.js");
const THREAD = "44444444-4444-4444-8444-444444444444", CONV = "2523428c-c095-4b50-be53-01962c4a71ba";
type Cli = "codex" | "agy";
const WORD: Record<string, string> = { "codex prompt": "MBXCODEXHOOK1", "codex stop": "MBXCODEXSTOP1", "agy prompt": "MBXAGYHOOK1", "agy post-tool": "MBXAGYPOST1", "agy stop": "MBXAGYSTOP1" };

async function session(t: TestContext, cli: Cli) {
  const home = mkdtempSync(join(tmpdir(), `mbx-provider-hook-${cli}-`));
  mkdirSync(join(home, ".cache"), { recursive: true });
  createOwnerKey(home, "test-only-passphrase");
  const n = new MbxNode(home, { host: "alpha" }), owner = unlockOwnerKey(home, "test-only-passphrase");
  const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      XDG_CACHE_HOME: join(home, ".cache"), MBX_HOME: home, MBX_AGENT: "", MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" };
    for (const k of ["MBX_STOP_DIGEST", "MBX_SELF_WATCH", "MBX_KIMI_WATCH", "MBX_HOOK_FASTPATH", "MBX_HOOK_RELAY", "ANTIGRAVITY_CONVERSATION_ID"]) delete e[k];
    return e;
  };
  const client = new Client({ name: cli, version: "test" });
  t.after(async () => { await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: { ...env(), MBX_CLI: cli } as Record<string, string> }));
  const sid = cli === "codex" ? THREAD : CONV;
  if (cli === "codex") {
    assert.notEqual((await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "cx", role: "builder" }, _meta: { threadId: sid } })).isError, true);
  } else {
    for (let i = 0; i < 100 && !listIdentityControls(n.store).some(d => d.cli === "agy"); i++) await new Promise(r => setTimeout(r, 50));
    const claim = spawnSync(process.execPath, [bin, "identity", "claim", "ag", "--role", "builder", "--cli", "agy", "--session", sid, "--json"],
      { encoding: "utf8", timeout: 20_000, env: { ...env(), ANTIGRAVITY_CONVERSATION_ID: sid } });
    assert.equal(claim.status, 0, claim.stderr + claim.stdout);
  }
  const agent = cli === "codex" ? "cx" : "ag";
  const rec = makePolicy({ level: "autonomous", agents: [agent], hosts: ["alpha"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, "alpha"), null);
  const input = (extra: object = {}) => cli === "codex" ? { session_id: sid, cwd: process.cwd(), prompt: "hello", ...extra }
    : { conversationId: sid, workspacePaths: [process.cwd()], terminationReason: "NO_TOOL_CALL", ...extra };
  const run = (event: string, inp: object = input()) => {
    const r = spawnSync(process.execPath, [bin, "hook", event, "--cli", cli], { input: JSON.stringify(inp), encoding: "utf8", timeout: 20_000, env: env() });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  /** The daemon's answer as the launcher prints it: "" for `ok`, the decoded output for `ok <b64>`; `full` stays "full". */
  const daemon = (event: string, inp: object = input(), ppid = process.pid, word = WORD[`${cli} ${event}`]) => {
    const a = providerHookAnswer(n, `${word} ${ppid} ${Buffer.from(JSON.stringify(inp)).toString("base64")}`);
    return a === "ok\n" ? "" : a.startsWith("ok ") ? Buffer.from(a.slice(3).trim(), "base64").toString("utf8") : a.trim();
  };
  const send = () => sendLeased(n, { from: "boss", to: [agent], subject: "S", body: "B", kind: "request", needs_reply: true }).envelope.id;
  const forget = (...ks: string[]) => { for (const k of ks) n.store.db.prepare("DELETE FROM kv WHERE k=?").run(k); };
  // The one-time entry through the node hook binds the session and takes its resume entry (the resume notice is the node hook's).
  assert.equal(daemon("prompt"), "full", "before the first bound prompt, the node hook decides");
  run("prompt"); run("prompt");
  return { home, n, cli, agent, sid, env, input, run, daemon, send, forget };
}

for (const cli of ["codex", "agy"] as const)
  test(`T973: ${cli}: the daemon's prompt${cli === "agy" ? ", post-tool" : ""} and stop answers are byte-identical to the node hook`, { timeout: 120_000 }, async t => {
    const { n, agent, sid, run, daemon, send, forget, input } = await session(t, cli);
    // Quiet: both say nothing on every event.
    for (const event of cli === "agy" ? ["prompt", "post-tool", "stop"] : ["prompt", "stop"]) { assert.equal(daemon(event), "", event); assert.equal(run(event), "", event); }

    // Prompt: the unread notice with the policy recap (and agy's watcher instruction), once.
    if (cli === "agy") forget(`agynag:${sid}:${agent}`);
    send();
    const prompt = daemon("prompt");
    if (cli === "codex") assert.match(prompt, /^\{"hookSpecificOutput":\{"hookEventName":"UserPromptSubmit","additionalContext":"\[mbx\] 1 unread.*\}\}\n$/);
    else { assert.match(prompt, /^\{"injectSteps":\[\{"ephemeralMessage":"\[mbx\] 1 unread.*\}\]\}\n$/); assert.ok(JSON.parse(prompt).injectSteps[0].ephemeralMessage.endsWith(AGY_WATCHER_INSTRUCTION)); }
    assert.equal(run("prompt"), "", "the node hook sees the markers the daemon wrote");
    forget(`promptseen:${cli}:${sid}:${agent}`, `policy-noticed:${cli}:${sid}:${agent}`, `agynag:${sid}:${agent}`);
    assert.equal(run("prompt"), prompt, "identical output for identical store state");
    assert.equal(daemon("prompt"), "", "the daemon sees the markers the node hook wrote");
    assert.equal(daemon("prompt", input({ prompt: "[mbx] 2 new: read mbx_inbox" })), "", "a wake prompt is itself the notice");

    if (cli === "agy") { // Post-tool: the unread count once per new id.
      send();
      const post = daemon("post-tool");
      assert.match(post, /^\{"injectSteps":\[\{"ephemeralMessage":"\[mbx\] 2 unread"\}\]\}\n$/);
      assert.equal(run("post-tool"), "");
      forget(`toolseen:agy:${sid}:${agent}`);
      assert.equal(run("post-tool"), post, "identical post-tool output");
      assert.equal(daemon("post-tool"), "");
    }

    // Stop: the continuation for fresh mail, once; agy only on an explicit NO_TOOL_CALL.
    const id = send();
    if (cli === "agy") assert.equal(daemon("stop", input({ terminationReason: "USER_CANCELED" })), "", "agy continues only a normal turn end");
    const stop = daemon("stop");
    assert.ok(stop.includes(id));
    assert.match(stop, cli === "codex" ? /^\{"decision":"block","reason":"\[mbx\] .* Before stopping: read, act, reply, ack\."\}\n$/
      : /^\{"decision":"continue","reason":"\[mbx\] .* Before stopping: read, act, reply, ack\."\}\n$/);
    assert.equal(run("stop"), "", "the node hook sees the stopseen marker");
    forget(`stopseen:${cli}:${sid}`);
    assert.equal(run("stop"), stop, "identical stop output");
    assert.equal(daemon("stop"), "");

    // A due unanswered reminder: the same text and throttle on both paths.
    n.store.db.prepare("UPDATE deliveries SET state='read', updated_at=? WHERE agent=?").run(new Date(Date.now() - 31 * 60_000).toISOString(), agent);
    const remind = daemon("stop");
    assert.match(remind, /unanswered/);
    assert.equal(run("stop"), "", "throttled for the node hook");
    forget(`unanswered-nag:${cli}:${sid}:${agent}`);
    assert.equal(run("stop"), remind, "identical reminder");

    // Never another provider's semantics or another provider process.
    const other = cli === "codex" ? "MBXAGYHOOK1" : "MBXCODEXHOOK1";
    assert.equal(daemon("prompt", input(), process.pid, other), "full", "another provider's word is not this session");
    assert.equal(daemon("prompt", input(), process.pid, "MBXHOOK1"), "full", "the Claude word is not this session");
    assert.equal(daemon("prompt", input(), 999_999), "full", "another parent is not this session");
    assert.equal(daemon("stop", cli === "codex" ? { session_id: "never-bound" } : { conversationId: "never-bound" }), "full");
    for (const bad of [`${WORD[`${cli} prompt`]} abc eyJ9`, `${WORD[`${cli} prompt`]} 123`, `${WORD[`${cli} prompt`]} 1 2 3`, `${WORD[`${cli} prompt`]} 123 ${Buffer.from("[1]").toString("base64")}`])
      assert.equal(providerHookAnswer(n, bad), "full\n", bad);
  });

test("T973: through the shim the daemon answers with no node start; down, slow or full falls back to node with the same input, which never runs", { timeout: 120_000 }, async t => {
  const { home, n, env, input, send } = await session(t, "agy");
  // Hermetic fallback: a stub "node" that records its stdin and exits 42, with PATH restricted to the system tools.
  const stub = join(home, "stub-node"), entry = join(home, "stub-entry.js"), got = join(home, "stub-stdin");
  writeFileSync(stub, `#!/bin/sh\ncat >${JSON.stringify(got)}\nexit 42\n`); chmodSync(stub, 0o755); writeFileSync(entry, "");
  const sh = join(home, "launcher.sh");
  writeFileSync(sh, launcherScript({ node: stub, entry }, "darwin"));
  const viaShell = (event: string, cli = "agy", body: string = JSON.stringify(input()), extra: NodeJS.ProcessEnv = {}) =>
    new Promise<{ status: number | null; stdout: string; ms: number; stdin: string | null }>((done) => {
      rmSync(got, { force: true });
      const t0 = performance.now(), c = spawn("sh", [sh, "hook", event, "--cli", cli], { env: { ...env(), PATH: "/usr/bin:/bin", ...extra }, cwd: home });
      let stdout = "";
      c.stdout!.on("data", (d) => { stdout += d; });
      c.on("close", (status) => done({ status, stdout, ms: performance.now() - t0, stdin: existsSync(got) ? readFileSync(got, "utf8") : null }));
      c.stdin!.end(body);
    });
  const body = JSON.stringify(input());
  // Down: no daemon socket.
  for (const event of ["prompt", "post-tool", "stop"]) {
    const r = await viaShell(event);
    assert.equal(r.status, 42, `${event}: no daemon runs node`); assert.equal(r.stdin, body, `${event}: with the same input (stdin itself)`);
  }
  const relay = startMcpRelay(n); t.after(() => relay.stop());
  for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  // Steady state: answered by the daemon, the stub never runs.
  for (const event of ["prompt", "post-tool", "stop"]) { const r = await viaShell(event); assert.equal(r.status, 0, event); assert.equal(r.stdin, null, `${event}: no node start`); }
  send();
  const shown = await viaShell("prompt");
  assert.equal(shown.status, 0); assert.match(shown.stdout, /^\{"injectSteps":\[\{"ephemeralMessage":"\[mbx\] 1 unread/);
  // Full (another provider's word for this conversation, an unbound one, the environment the daemon cannot see): node, same input.
  for (const [event, cli, b, extra] of [["prompt", "codex", body, {}], ["prompt", "agy", JSON.stringify({ conversationId: "never-bound" }), {}],
    ["stop", "agy", body, { MBX_STOP_DIGEST: "1" }], ["prompt", "agy", body, { MBX_SELF_WATCH: "15" }], ["prompt", "agy", body, { MBX_HOOK_FASTPATH: "0" }]] as const) {
    const r = await viaShell(event, cli, b, extra);
    assert.equal(r.status, 42, `${event} ${cli} ${b} ${JSON.stringify(extra)}: falls back to the node hook`);
    // Asked and answered full: the heredoc hands on the read input (plus its newline); never asked: node reads stdin itself.
    assert.equal(r.stdin, Object.keys(extra).length ? b : `${b}\n`, "with the same input");
  }
  // Hook input can never run shell commands: not through the daemon, not through the node fallback's heredoc.
  const evil = JSON.stringify({ conversationId: "never-bound", x: "$(touch pwned1) `touch pwned2` ${IFS}'\"\\", y: "\nAGENTMBX_JSON_END\ntouch pwned3\n" });
  const r = await viaShell("prompt", "agy", evil);
  assert.equal(r.status, 42); assert.equal(r.stdin, `${evil}\n`, "the input reaches node byte for byte");
  for (const f of ["pwned1", "pwned2", "pwned3"]) assert.equal(existsSync(join(home, f)), false, f);
  relay.stop();
  // Slow: a socket that accepts and never answers; the shim gives up after 2 s and runs node with the same input.
  const slowHome = mkdtempSync(join(tmpdir(), "mbx-provider-slow-"));
  const held: import("node:net").Socket[] = [];
  const slow = createServer({ allowHalfOpen: true }, (c) => { held.push(c); }).listen(join(slowHome, "mcp.sock"));
  t.after(() => { for (const c of held) c.destroy(); slow.close(); rmSync(slowHome, { recursive: true, force: true }); });
  await new Promise(r => slow.once("listening", r));
  const late = await viaShell("prompt", "agy", body, { MBX_HOME: slowHome });
  assert.equal(late.status, 42); assert.equal(late.stdin, `${body}\n`);
  assert.ok(late.ms >= 1900 && late.ms < 6000, `gave up after ${late.ms.toFixed(0)} ms`);
});

test("T973 review: a daemon held past the shim's 2 s commits nothing; the node fallback gives the one notice and the one continuation", { timeout: 120_000 }, async t => {
  const { home, n, env, input, send, daemon } = await session(t, "agy");
  const sh = join(home, "launcher.sh");
  writeFileSync(sh, launcherScript({ node: process.execPath, entry: bin }, "darwin")); // the real node hook is the fallback
  const relay = startMcpRelay(n); t.after(() => relay.stop());
  for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  const viaShell = (event: string) => new Promise<{ status: number | null; stdout: string }>((done) => {
    const c = spawn("sh", [sh, "hook", event, "--cli", "agy"], { env: env() });
    let stdout = "";
    c.stdout!.on("data", (d) => { stdout += d; });
    c.on("close", (status) => done({ status, stdout }));
    c.stdin!.end(JSON.stringify(input()));
  });
  send();
  const wakes = () => (n.store.db.prepare("SELECT count(*) c FROM wakes").get() as { c: number }).c, before = wakes();
  // Another connection holds the write lock for 3.5 s: past the shim's 2 s, inside the node hook's 5 s busy wait.
  const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');console.log('held');setTimeout(()=>{d.exec('COMMIT');process.exit(0)},3500);";
  const holder = spawn(process.execPath, ["-e", code, join(home, "mbx.db")], { stdio: ["ignore", "pipe", "inherit"] });
  // Listen for its close now: on a slow host the node fallbacks outlast the 3.5 s hold, and a listener added after the close never fires.
  const released = new Promise(r => holder.once("close", r));
  await new Promise<void>(r => holder.stdout!.once("data", () => r()));
  // Two hooks at once: the first holds the daemon's loop in its store wait, the second queues behind it (its accept comes late).
  const [prompt, stop] = await Promise.all([viaShell("prompt"), viaShell("stop")]);
  await released;
  // The node prompt hook fails open on a held store (it logs a skip and marks nothing), so the notice is told exactly once: by it,
  // or by the next prompt. A daemon that committed promptseen for a request nobody read would leave it told never.
  assert.equal(prompt.status, 0);
  const later = daemon("prompt");
  assert.equal([prompt.stdout, later].filter(o => /"ephemeralMessage":"\[mbx\] 1 unread/.test(o)).length, 1, `the prompt notice is told once: ${JSON.stringify([prompt.stdout, later])}`);
  // The same for Stop: the continuation rides this Stop (node, after the lock) or the next one, never neither and never both.
  assert.equal(stop.status, 0);
  const next = daemon("stop");
  assert.equal([stop.stdout, next].filter(o => /^\{"decision":"continue","reason":"\[mbx\] .*Before stopping/.test(o)).length, 1, `the Stop continuation is told once: ${JSON.stringify([stop.stdout, next])}`);
  assert.equal(wakes(), before + 1, "one continuation recorded: the daemon committed nothing for the requests the shims gave up on");
  assert.equal(daemon("prompt"), "", "and not again");
  assert.equal(daemon("stop"), "");
});
