// T942: whole-integration benchmark. Times the flows agents use (CLI verbs, MBXRPC1, MCP tool calls, end-to-end wake delivery,
// MCP cold start, idle RSS) against one or two builds, each in its own temp MBX_HOME, HOME and XDG dirs with its own daemon.
// It never touches ~/.local/share/agentmbx or the live daemon: every child gets a built-from-scratch environment.
//
//   node bench/integration.ts [--n 30] [--baseline <dir of an installed agentmbx package>] [--only cli,rpc,mcp,hook,e2e,cold,rss] [--json <file>] [--seed 10000] [--stages]
//     [--others 5] [--idle 2100] [--gap 300]
//
// --seed <n> (T958) pre-fills each store with n 1 KiB messages (direct mail both ways and a 4-recipient group) before the daemon
// starts, so the rows show a lived-in store, as CLEO's replay of 10k messages does. MBXRPC1 send rows then send 1 KiB bodies.
// --stages (T958) runs each build's daemon with MBX_RPC_STAGES=1 and prints its MBXRPC1 send and inbox rows split by stage (a build
// without stage timing shows none). T966: it also splits every pooled MBXRPC1 call on the client's side (encode, write, the wire
// both ways on the host's monotonic clock, the daemon's own span, decode), so the gap between the daemon's stages and what a client
// waits shows where it goes. A build whose answers carry no `mono` marks shows the client's own segments only.
//
// The current build is this checkout's dist/ (bin/agentmbx.js without AGENTMBX_DEV), the same shape npm installs.
// Prints a markdown table (flow, baseline p50/p95, current p50/p95, speedup); flows a build lacks are n/a.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const N = Math.max(1, Number(arg("n") ?? 30));
const ONLY = new Set((arg("only") ?? "cli,rpc,mcp,hook,e2e,cold,rss").split(","));
const WARMUP = 3;
const SEED = Math.max(0, Number(arg("seed") ?? 0));
/** The group a seeded bench sends to: four registered agents with no session (no wake target). */
const GROUP = ["bench-sink", "bench-g1", "bench-g2", "bench-g3"];
const KIB = "x".repeat(1024);
const STAGES = process.argv.includes("--stages");
/** --others (T1071): this many other live agent sessions (idle fixture processes bound in the store), as on a working host. */
const OTHERS = Math.max(0, Number(arg("others") ?? 0));
/** --idle (T1071): each e2e trial first waits this many ms more, so the sender is idle past the process table's 2 s window. */
const IDLE = Math.max(0, Number(arg("idle") ?? 0));
/** --gap (T1092): this many ms of quiet before each pooled MBXRPC1 call, as CLEO's harness paces its sends (it reads a notification
 *  and the delivery rows between them), so the daemon's caches age between calls as they do there. */
const GAP = Math.max(0, Number(arg("gap") ?? 0));
/** --stages: each MBXRPC1 send and inbox row's timed samples, stage by stage (ms). */
const stageSamples = new Map<string, Map<string, number[]>>();
function addStages(row: string, i: number, stages: Record<string, number> | undefined) {
  if (i < 0 || !stages) return;
  const m = stageSamples.get(row) ?? new Map<string, number[]>(); stageSamples.set(row, m);
  for (const [k, v] of Object.entries(stages)) { const xs = m.get(k) ?? []; xs[i] = v; m.set(k, xs); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

export interface Stats { n: number; p50: number; p95: number; p99: number; max: number }
/** Nearest-rank percentiles over the samples, in ms. */
export function stats(xs: number[]): Stats {
  const s = [...xs].sort((a, b) => a - b), at = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s[s.length - 1]! };
}
type Result = Stats | { na: string } | { mb: number };
interface Build { label: string; pkg: string; version: string; lib: string }

function build(label: string, pkg: string): Build {
  const version = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string }).version;
  return { label, pkg, version, lib: join(pkg, "dist") };
}

/** A temp world: its own HOME, XDG dirs and MBX_HOME, and an environment built from nothing but PATH. */
function world(tag: string) {
  const root = mkdtempSync(join(tmpdir(), `mbxb-${tag}-`)), home = join(root, "m"), proj = join(root, "p");
  mkdirSync(proj); mkdirSync(join(root, "h"));
  const env: Record<string, string> = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: "en_US.UTF-8", TMPDIR: tmpdir(),
    HOME: join(root, "h"), XDG_CONFIG_HOME: join(root, "x", "c"), XDG_DATA_HOME: join(root, "x", "d"), XDG_STATE_HOME: join(root, "x", "s"),
    XDG_CACHE_HOME: join(root, "x", "k"), MBX_HOME: home, MBX_NO_DESKTOP: "1", MBX_NO_MDNS: "1", MBX_NO_UPDATE_CHECK: "1",
  };
  return { root, home, proj, env };
}
type World = ReturnType<typeof world>;

/** Loopback port the daemon's LAN server can bind; it stays on 127.0.0.1 and advertises nothing. */
const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

/** Create the store with the build's own code (so its schema version matches), the agents, a test owner key and a signed
 *  autonomous policy for the wake targets (as test/helpers/wake-lease.ts does). */
async function seed(b: Build, w: World, port: number, others: number[] = []) {
  const script = join(w.root, "seed.mjs"), u = (f: string) => JSON.stringify(pathToFileURL(join(b.lib, f)).href);
  writeFileSync(script, `const { MbxNode } = await import(${u("node.js")});
const { createOwnerKey, unlockOwnerKey } = await import(${u("owner.js")});
const { acceptSigned, makePolicy } = await import(${u("policy.js")});
const { canonical, signData } = await import(${u("crypto.js")});
const n = new MbxNode(process.env.MBX_HOME, { host: "bench", port: ${port}, bind: "127.0.0.1" });
for (const a of ["bench-a", "bench-b", "bench-c", ...${JSON.stringify(GROUP)}]) n.registerAgent(a);
createOwnerKey(n.home, "bench-only-passphrase"); n.syncOwner();
const owner = unlockOwnerKey(n.home, "bench-only-passphrase");
for (const a of ["bench-b", "bench-c"]) { const rec = makePolicy({ level: "autonomous", agents: [a], hosts: [n.host], ownerPub: owner.publicKey });
  const e = acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host); if (e) throw new Error(e); }
// --seed: direct mail both ways between bench-a and bench-sink, and group mail from bench-a, 1 KiB each.
const body = ${JSON.stringify(KIB)}, group = ${JSON.stringify(GROUP)};
for (let i = 0; i < ${SEED}; i++) {
  const k = i % 4, from = k === 1 || k === 2 ? "bench-sink" : "bench-a", to = k === 3 ? group : k === 0 ? ["bench-sink"] : ["bench-a"];
  n.send({ from, to, subject: "seed " + i, body, kind: "message", needs_reply: false, refs: [] });
}
// --others: each fixture process is another agent's live session.
${JSON.stringify(others)}.forEach((pid, i) => { n.registerAgent("bench-o" + i); n.bindSession({ agent: "bench-o" + i, cli: "claude", session_id: "other-" + i, pid, cwd: process.cwd() }); });
n.close();`);
  await run(process.execPath, [script], w.env, w.proj);
}

function run(cmd: string, args: string[], env: Record<string, string>, cwd: string): Promise<{ ms: number; stdout: string; stderr: string }> {
  const t0 = now();
  return new Promise((res, rej) => execFile(cmd, args, { env, cwd, maxBuffer: 32 << 20 }, (e, stdout, stderr) => {
    if (e) rej(Object.assign(new Error(`${args.slice(0, 3).join(" ")}: ${stderr || e.message}`.slice(0, 600)), { stdout }));
    else res({ ms: now() - t0, stdout, stderr });
  }));
}

/** Only the macOS daemon starts the control socket. Other hosts still serve the local mailbox. */
async function startDaemon(b: Build, w: World): Promise<ChildProcess> {
  const d = spawn(process.execPath, [join(b.pkg, "bin", "agentmbx.js"), "daemon"], { env: STAGES ? { ...w.env, MBX_RPC_STAGES: "1" } : w.env, cwd: w.proj, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; d.stdout!.on("data", (x) => { log += x; }); d.stderr!.on("data", (x) => { log += x; });
  const sock = join(w.home, "mcp.sock");
  for (let i = 0; i < 200; i++) {
    if (d.exitCode !== null || d.signalCode !== null) throw new Error(`daemon exited: ${log}`);
    if (/listening/.test(log) && (process.platform !== "darwin" || existsSync(sock))) return d;
    await sleep(50);
  }
  d.kill(); // The caller cannot add a failed start to its cleanup list.
  throw new Error(`daemon not ready: ${log}`);
}

/** A fake Claude inbox socket, named <this pid>.sock as Claude names its own; each post is stamped with its arrival time and token. */
function fakeInbox(dir: string) {
  const path = join(dir, `${process.pid}.sock`), posts: { at: number; token: string }[] = [];
  const server: Server = createServer((c: Socket) => {
    let buf = "";
    c.on("data", (x) => { buf += x; });
    c.on("end", () => {
      const at = now(), auth = buf.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as { type: string; token?: string }; } catch { return null; } }).find((m) => m?.type === "auth");
      posts.push({ at, token: auth?.token ?? "" }); c.end();
    });
  });
  return { path, posts, server, listening: new Promise<void>((r) => server.listen(path, r)) };
}

async function mcpSession(b: Build, w: World, agent: string, extra: Record<string, string> = {}, relayed = false, launcher = "") {
  const env = { ...w.env, MBX_AGENT: agent, MBX_CLI: "claude", MBX_MCP_RELAY: relayed ? "1" : "0", ...extra };
  const transport = new StdioClientTransport(relayed ? { command: "/bin/sh", args: [launcher, "mcp"], env, cwd: w.proj, stderr: "ignore" }
    : { command: process.execPath, args: [join(b.pkg, "bin", "agentmbx.js"), "mcp"], env, cwd: w.proj, stderr: "ignore" });
  const client = new Client({ name: "mbx-bench", version: "1" });
  const t0 = now();
  await client.connect(transport);
  return { client, transport, coldMs: now() - t0, pid: transport.pid! };
}
const toolText = (r: unknown) => ((r as { content?: { text?: string }[] }).content?.[0]?.text ?? "");
async function tool(client: Client, name: string, args: Record<string, unknown>) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${toolText(r)}`);
  return r;
}

/** The host's monotonic clock in ms, the clock the daemon's `mono` marks use (src/rpc-stages.ts monoMs). */
const mono = () => Number(process.hrtime.bigint()) / 1e6;
/** --stages (T966): each pooled MBXRPC1 row's client-side segments, sample by sample (ms). */
const clientSamples = new Map<string, Map<string, number[]>>();
type Answer = { ok: boolean; data?: unknown; error?: { code: string; message: string }; stages?: Record<string, number>; mono?: { in: number; out: number }; client?: Record<string, number> };
function addClient(row: string, i: number, x: Answer) {
  if (i < 0 || !STAGES || !x.client) return;
  const m = clientSamples.get(row) ?? new Map<string, number[]>(); clientSamples.set(row, m);
  for (const [k, v] of Object.entries(x.client)) { const xs = m.get(k) ?? []; xs[i] = v; m.set(k, xs); }
}
/** One persistent MBXRPC1 connection: requests go out as lines, answers match by id. Each answer carries `client`: its segments
 *  on this side, and with the daemon's `mono` marks the wire both ways and the daemon's span (T966). */
function rpcConnection(sock: string) {
  type Wait = { res: (r: Answer) => void; t0: number; enc: number; wrote: number };
  const c = createConnection(sock), waiting = new Map<string, Wait>();
  let buf = "", seq = 0;
  c.on("data", (x) => {
    const got = mono();
    buf += x;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const r = JSON.parse(Buffer.from(buf.slice(0, i), "base64").toString("utf8")) as Answer & { id: string }, parsed = mono();
      buf = buf.slice(i + 1);
      const w = waiting.get(r.id); waiting.delete(r.id);
      if (!w) continue;
      r.client = { "client: encode request (JSON + base64)": w.enc - w.t0, "client: socket write": w.wrote - w.enc,
        ...(r.mono ? { "wire in: client write to daemon line": r.mono.in - w.wrote, "daemon: line to answer": r.mono.out - r.mono.in,
          "wire out: daemon answer to client data (encode, write, wake)": got - r.mono.out } : { "write to answer data": got - w.wrote }),
        "client: decode answer (base64 + JSON)": parsed - got, "client total": parsed - w.t0 };
      w.res(r);
    }
  });
  const ready = new Promise<void>((res, rej) => { c.once("connect", () => res()); c.once("error", rej); });
  const call = (verb: string, args: Record<string, unknown> = {}) => new Promise<Answer>((res) => {
    const id = `r${++seq}`, t0 = mono();
    const line = `MBXRPC1 ${Buffer.from(JSON.stringify({ v: 1, id, verb, args, deadline_ms: 8000 })).toString("base64")}\n`, enc = mono();
    const w: Wait = { res, t0, enc, wrote: enc }; waiting.set(id, w);
    c.write(line); w.wrote = mono();
  });
  return { ready, call, close: () => c.end() };
}

/** T957: a fake Claude for the hook rows. Its own pid is the provider pid: Claude's session file for that pid sits in the temp HOME
 *  (~/.claude/sessions/<pid>.json, as Claude writes it), it starts the session's MCP server (the launcher's relay shim) and runs every
 *  hook as Claude does, `sh <launcher> hook <event> --cli claude` with the hook JSON on stdin, so each hook's $PPID is this process.
 *  The bench's own sessions share the bench's pid and would make the binding ambiguous, hence a process of its own. Each fast path is
 *  first proven with a launcher that cannot start node (it exits 97 where the node hook would start), then timed through the real one;
 *  a row whose proof fails fails the run.
 *  argv: <launcher> <no-node launcher> <claude-posttool.sh> <n> <warm-up>. Prints {rows: {name: ms[]}} or {error}. */
const HOOK_PROVIDER = String.raw`import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [launcher, noNode, posttool, nStr, wStr] = process.argv.slice(2), N = Number(nStr), WARM = Number(wStr), sid = "bench-hook-" + process.pid;
mkdirSync(join(process.env.HOME, ".claude/sessions"), { recursive: true });
writeFileSync(join(process.env.HOME, ".claude/sessions", process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: process.cwd() }));
const exec = (cmd, args, input, env = {}) => new Promise((res) => { const t0 = performance.now();
  const c = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] }); let out = "", err = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; });
  c.on("close", (code) => res({ code, out, err, ms: performance.now() - t0 })); c.stdin.end(JSON.stringify(input)); });
const fail = (m) => { process.stdout.write(JSON.stringify({ error: m }) + "\n"); process.exit(0); };
// The session's MCP server: initialize, then mbx_whoami, which binds the mailbox to this Claude session.
const mcp = spawn("/bin/sh", [launcher, "mcp"], { stdio: ["pipe", "pipe", "ignore"] }); let buf = ""; const waiting = new Map();
mcp.stdout.on("data", (d) => { buf += d; for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
const rpc = (id, method, params) => new Promise((res) => { waiting.set(id, res); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench-claude", version: "1" } });
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const who = await rpc(2, "tools/call", { name: "mbx_whoami", arguments: {} });
if (who.error || who.result?.isError) fail("mbx_whoami: " + JSON.stringify(who).slice(0, 300));
const hook = (event, l = launcher, env) => exec("/bin/sh", [l, "hook", event, "--cli", "claude"], { session_id: sid, cwd: process.cwd(), hook_event_name: event, prompt: "hello", stop_hook_active: false }, env);
const post = (l = launcher) => exec("/bin/sh", [posttool, "/bin/sh", l], { session_id: sid, cwd: process.cwd(), hook_event_name: "PostToolUse", tool_name: "Bash" });
// The first prompt of the entry is the full hook's (resume notice, entry record); the first post-tool writes the marker the sh path compares.
for (const f of [() => hook("prompt"), () => hook("prompt"), () => post(), () => post(), () => hook("stop")]) { const r = await f(); if (r.code !== 0) fail("priming hook exited " + r.code + ": " + r.err.slice(0, 300)); }
const rows = {}, proven = {};
const time = async (name, f, check) => { if (check) { const r = await check(); proven[name] = r.code === 0; }
  const xs = []; for (let i = 0; i < N + WARM; i++) { const r = await f(); if (r.code !== 0) fail(name + " exited " + r.code + ": " + r.err.slice(0, 300)); if (i >= WARM) xs.push(r.ms); } rows[name] = xs; };
if (process.env.MBXB_CONTROL) await time("Claude prompt hook, fast path (MBXHOOK1 via the launcher)", () => hook("prompt"), () => hook("prompt", noNode));
await time("Claude prompt hook, node path (MBX_HOOK_FASTPATH=0)", () => hook("prompt", launcher, { MBX_HOOK_FASTPATH: "0" }));
// A full prompt can advance the marker. Consume that change before measuring the no-change path.
if ((await post()).code !== 0) fail("post-tool marker priming failed");
await time("Claude post-tool hook, claude-posttool.sh (nothing new)", () => post(), () => post(noNode));
if (process.env.MBXB_CONTROL) await time("Claude Stop hook, fast path (MBXSTOP1 via the launcher)", () => hook("stop"), () => hook("stop", noNode));
mcp.stdin.end(); process.stdout.write(JSON.stringify({ rows, proven }) + "\n");
await new Promise((r) => { mcp.once("close", r); setTimeout(r, 3000); }); process.exit(0);
`;

/** `gap` (--gap): ms of quiet before each timed call, outside its time. */
async function timed(n: number, f: (i: number) => Promise<unknown>, gap = 0): Promise<Stats> {
  for (let i = 0; i < WARMUP; i++) await f(-1 - i);
  const xs: number[] = [];
  for (let i = 0; i < n; i++) { if (gap) await sleep(gap); const t0 = now(); await f(i); xs.push(now() - t0); }
  return stats(xs);
}
/** Resident set size in MB: the median of 5 ps samples 500 ms apart (one sample moves with the garbage collector). */
async function rssMb(pid: number) {
  const xs: number[] = [];
  for (let i = 0; i < 5; i++) { if (i) await sleep(500); xs.push(Number((await run("/bin/ps", ["-o", "rss=", "-p", String(pid)], { PATH: "/usr/bin:/bin" }, "/")).stdout.trim()) / 1024); }
  return stats(xs).p50;
}

async function measure(b: Build, hasRpc: boolean): Promise<Map<string, Result>> {
  const out = new Map<string, Result>(), w = world(b.version.replace(/\./g, "")), bin = join(b.pkg, "bin", "agentmbx.js");
  const children: ChildProcess[] = [], clients: Client[] = [];
  const inbox = fakeInbox(w.root); await inbox.listening;
  let daemon: ChildProcess | undefined;
  // --others: harmless idle processes, killed by their own handles at the end; each exit is observed from its spawn.
  const others = Array.from({ length: OTHERS }, () => {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore" });
    return { c, exited: new Promise((r) => c.once("exit", r)) };
  });
  try {
    await seed(b, w, await freePort(), others.map((o) => o.c.pid!));
    daemon = await startDaemon(b, w); children.push(daemon);
    const control = existsSync(join(w.home, "mcp.sock"));
    const via = control ? "relay shim" : "in-process fallback";
    if (ONLY.has("rss")) { await sleep(3000); out.set("RSS daemon idle at start (MB)", { mb: await rssMb(daemon.pid!) }); }
    const { launcherScript } = await import(pathToFileURL(join(b.lib, "launcher.js")).href) as { launcherScript: (t: { node: string; entry: string }) => string };
    const launcher = join(w.root, "agentmbx");
    writeFileSync(launcher, launcherScript({ node: process.execPath, entry: bin }), { mode: 0o755 });

    // a: the caller (in-process MCP server, the lease every CLI and RPC call acts under). b and c: wake targets with a fake Claude socket.
    const a = await mcpSession(b, w, "bench-a"); clients.push(a.client);
    const who = (await tool(a.client, "mbx_whoami", {})).structuredContent as Record<string, unknown>;
    const sid = String((who.session as { id?: string } | undefined)?.id ?? who.session_id ?? `mcp-${a.pid}`);
    const sel = ["--as", "bench-a", "--cli", "claude", "--session", sid];
    const cli = (...args: string[]) => run(process.execPath, [bin, ...args], w.env, w.proj);
    // b: a wake target with a live session (its fake Claude socket), started once for the rpc and e2e rows.
    let bLive: Promise<unknown> | undefined;
    const liveB = () => bLive ??= (async () => { const s = await mcpSession(b, w, "bench-b", { CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "tok-b" }); clients.push(s.client); await tool(s.client, "mbx_whoami", {}); })();

    if (ONLY.has("cli")) {
      out.set("node -e 0 (process floor)", await timed(N, () => run(process.execPath, ["-e", "0"], w.env, w.proj)));
      // node start plus loading the CLI's modules, with no command run: what every CLI call pays before it does anything
      const cliUrl = pathToFileURL(join(b.lib, "cli.js")).href;
      out.set("CLI module load only (import dist/cli.js)", await timed(N, () => run(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(cliUrl)})`], w.env, w.proj)));
      out.set("CLI --version", await timed(N, () => cli("--version")));
      out.set("CLI whoami --json", await timed(N, () => cli("whoami", ...sel, "--json")));
      out.set("CLI send", await timed(N, (i) => cli("send", ...sel, "--to", "bench-sink", "--subject", `cli ${i}`, "-m", "body", "--json")));
      // mail for a to read and ack: sent by sink through the store, outside the timings
      const ids: string[] = [];
      const sinkSend = await mcpSession(b, w, "bench-sink"); clients.push(sinkSend.client);
      for (let i = 0; i < N + WARMUP; i++) {
        const r = await tool(sinkSend.client, "mbx_send", { to: ["bench-a"], subject: `for a ${i}`, body: "hello", kind: "message" });
        const id = (r.structuredContent as { id?: string } | undefined)?.id ?? /\b[0-9A-Z]{26}\b/.exec(toolText(r))?.[0];
        if (!id) throw new Error(`mbx_send gave no id: ${toolText(r)}`);
        ids.push(id);
      }
      await sinkSend.client.close();
      out.set("CLI inbox --json", await timed(N, () => cli("inbox", ...sel, "--json")));
      let k = 0;
      out.set("CLI read", await timed(N, () => cli("read", ids[k++]!, ...sel)));
      k = 0;
      out.set("CLI ack", await timed(N, () => cli("ack", ids[k++]!, ...sel)));
    }

    if (ONLY.has("rpc")) {
      if (!control || !hasRpc) for (const v of ["version", "status", "inbox", "send"]) out.set(`MBXRPC1 ${v}`, { na: control ? "no MBXRPC1" : "no daemon control socket" });
      else {
        const r = rpcConnection(join(w.home, "mcp.sock")); await r.ready;
        const ok = async (verb: string, args: Record<string, unknown>, row?: string, i = -1) => {
          const x = await r.call(verb, args); if (!x.ok) throw new Error(`rpc ${verb}: ${x.error?.code} ${x.error?.message}`);
          if (row) { addStages(`${b.label} ${b.version}: ${row}`, i, x.stages); addClient(`${b.label} ${b.version}: ${row}`, i, x); }
        };
        const rsel = { as: "bench-a", cli: "claude", session: sid }, paced = (n: number, f: (i: number) => Promise<unknown>) => timed(n, f, GAP);
        out.set("MBXRPC1 version", await timed(N, () => ok("version", {})));
        out.set("MBXRPC1 status", await paced(N, (i) => ok("status", { cli: "claude", session: sid }, "MBXRPC1 status", i)));
        // T961: the inbox's default page (unread, up to 500), --all and --from, each split by stage.
        for (const [row, extra] of [["MBXRPC1 inbox", {}], ["MBXRPC1 inbox --all", { all: true }], ["MBXRPC1 inbox --from bench-sink", { from: "bench-sink" }]] as const)
          out.set(row, await paced(N, (i) => ok("inbox", { ...rsel, ...extra }, row, i)));
        const body = SEED ? KIB : "body";
        out.set("MBXRPC1 send", await paced(N, (i) => ok("send", { ...rsel, to: "bench-sink", subject: `rpc ${i}`, body }, "MBXRPC1 send", i)));
        out.set("MBXRPC1 send to a group of 4", await paced(N, (i) => ok("send", { ...rsel, to: GROUP, subject: `rpc group ${i}`, body }, "MBXRPC1 send to a group of 4", i)));
        // T966: CLEO's recipients are live sessions, so its sends also wake them (the first one pushes; the rest batch).
        await liveB();
        out.set("MBXRPC1 send to a live session (wake target)", await paced(N, (i) => ok("send", { ...rsel, to: "bench-b", subject: `rpc live ${i}`, body }, "MBXRPC1 send to a live session (wake target)", i)));
        r.close();
        // CLEO's shape (T958): the caller runs under two shells below the session's process, so its lease check walks parents.
        const nestedRow = "MBXRPC1 send from a nested shell", client = join(w.root, "rpc-client.mjs");
        writeFileSync(client, `import { createConnection } from "node:net";
const { sock, args, n, warmup } = JSON.parse(process.env.MBXB_RPC);
const c = createConnection(sock), waiting = new Map(); let buf = "", seq = 0;
c.on("data", (x) => { buf += x; for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) { const r = JSON.parse(Buffer.from(buf.slice(0, i), "base64").toString("utf8")); buf = buf.slice(i + 1); waiting.get(r.id)?.(r); } });
await new Promise((res) => c.once("connect", res));
const call = (a) => new Promise((res) => { const id = "n" + ++seq; waiting.set(id, res); c.write("MBXRPC1 " + Buffer.from(JSON.stringify({ v: 1, id, verb: "send", args: a, deadline_ms: 8000 })).toString("base64") + "\\n"); });
const out = [];
for (let i = -warmup; i < n; i++) { const t0 = performance.now(), r = await call({ ...args, subject: "nested " + i }); if (!r.ok) throw new Error(JSON.stringify(r.error)); if (i >= 0) out.push({ ms: performance.now() - t0, stages: r.stages }); }
c.end(); process.stdout.write(JSON.stringify(out));`);
        const inner = `${process.execPath} ${client}; true`;
        const nested = JSON.parse((await run("/bin/sh", ["-c", `/bin/sh -c '${inner}'; true`], { ...w.env, MBXB_RPC: JSON.stringify({ sock: join(w.home, "mcp.sock"), args: { ...rsel, to: "bench-sink", body }, n: N, warmup: WARMUP }) }, w.proj)).stdout) as { ms: number; stages?: Record<string, number> }[];
        out.set(nestedRow, stats(nested.map((x) => x.ms)));
        nested.forEach((x, i) => addStages(`${b.label} ${b.version}: ${nestedRow}`, i, x.stages));
        // CLEO's one-shot shape: a new connection per request, so the daemon proves the peer (lsof) every time
        out.set("MBXRPC1 status, new connection per call", await timed(N, async () => {
          const one = rpcConnection(join(w.home, "mcp.sock")); await one.ready;
          const x = await one.call("status", { cli: "claude", session: sid }); one.close();
          if (!x.ok) throw new Error(`rpc status: ${x.error?.code} ${x.error?.message}`);
        }));
      }
    }

    if (ONLY.has("hook")) {
      if (!control) out.set("Claude relay hooks", { na: "no daemon control socket" });
      // The fast paths need the daemon's MBXHOOK1/MBXSTOP1 answers and the sh posttool marker check; each row is proven first (see HOOK_PROVIDER).
      const script = join(w.root, "hook-provider.mjs"), noNode = join(w.root, "agentmbx-no-node");
      writeFileSync(script, HOOK_PROVIDER);
      const text = launcherScript({ node: process.execPath, entry: bin }), cut = text.indexOf('\nnode="$AGENTMBX_NODE"');
      if (cut < 0) throw new Error("launcher has no node section to cut");
      writeFileSync(noNode, `${text.slice(0, cut)}\nexit 97\n`, { mode: 0o755 });
      const r = JSON.parse((await run(process.execPath, [script, launcher, noNode, join(b.pkg, "skill", "scripts", "claude-posttool.sh"), String(N), String(WARMUP)],
        { ...w.env, MBX_AGENT: "bench-hook", MBX_CLI: "claude", MBXB_CONTROL: control ? "1" : "" }, w.proj)).stdout.trim().split("\n").pop()!) as { rows?: Record<string, number[]>; proven?: Record<string, boolean>; error?: string };
      if (r.error) throw new Error(`hook rows: ${r.error}`);
      const unproven = Object.keys(r.rows!).filter((k) => r.proven![k] === false);
      if (unproven.length) throw new Error(`${b.version}: the fast path did not answer without node (the no-node launcher exited nonzero): ${unproven.join("; ")}`);
      for (const [k, xs] of Object.entries(r.rows!)) out.set(k, stats(xs));
    }

    if (ONLY.has("mcp")) {
      out.set("MCP mbx_inbox (in-process)", await timed(N, () => tool(a.client, "mbx_inbox", {})));
      out.set("MCP mbx_send (in-process)", await timed(N, (i) => tool(a.client, "mbx_send", { to: ["bench-sink"], subject: `mcp ${i}`, body: "body", kind: "message" })));
      const rel = await mcpSession(b, w, "bench-relay", {}, true, launcher); clients.push(rel.client);
      out.set(`MCP mbx_inbox (${via})`, await timed(N, () => tool(rel.client, "mbx_inbox", {})));
      out.set(`MCP mbx_send (${via})`, await timed(N, (i) => tool(rel.client, "mbx_send", { to: ["bench-sink"], subject: `relay ${i}`, body: "body", kind: "message" })));
    }

    if (ONLY.has("e2e")) {
      // A sends (mbx_send from a's MCP session) until B's Claude socket gets the wake. The per-agent batching window (30 s) is
      // cleared before each trial, so each trial is one fresh wake.
      const db = new DatabaseSync(join(w.home, "mbx.db")); db.exec("PRAGMA busy_timeout=5000");
      const e2e = async (target: string, token: string) => {
        const xs: number[] = [];
        for (let i = 0; i < N + 1; i++) {
          // The push is a poll; trials started right after the previous wake would all land at the same phase of its period.
          // Stagger the start over 2 s so the trials sample the phase evenly, as mail arriving at random would.
          await sleep(IDLE + Math.round((i * 2000) / (N + 1)));
          db.exec("DELETE FROM wakes");
          const start = inbox.posts.length, t0 = now(); // the push can land before mbx_send returns
          await tool(a.client, "mbx_send", { to: [target], subject: `wake ${i}`, body: "b", kind: "request" });
          let got: number | undefined;
          for (let j = 0; j < 1000 && got === undefined; j++) { got = inbox.posts.slice(start).find((p) => p.token === token && p.at >= t0)?.at; if (got === undefined) await sleep(5); }
          if (got === undefined) {
            const audit = db.prepare("SELECT event, detail FROM audit WHERE detail LIKE ? ORDER BY rowid DESC LIMIT 5").all(`%${target}%`);
            throw new Error(`no wake for ${target} within 5 s (trial ${i}); recent audit: ${JSON.stringify(audit)}`);
          }
          if (i > 0) xs.push(got - t0); // the first trial warms the session
          await sleep(50);
        }
        return stats(xs);
      };
      await liveB();
      out.set("E2E send to wake (in-process MCP)", await e2e("bench-b", "tok-b"));
      const cSess = await mcpSession(b, w, "bench-c", { CLAUDE_CODE_MESSAGING_SOCKET: inbox.path, CLAUDE_CODE_MESSAGING_TOKEN: "tok-c" }, true, launcher); clients.push(cSess.client);
      await tool(cSess.client, "mbx_whoami", {});
      const row = `E2E send to wake (${via})`;
      try { out.set(row, await e2e("bench-c", "tok-c")); } catch (e) { out.set(row, { na: (e as Error).message }); }
      db.close();
    }

    if (ONLY.has("cold")) {
      const cold = async (relayed: boolean) => {
        const xs: number[] = [];
        for (let i = 0; i < N + 1; i++) {
          const s = await mcpSession(b, w, `bench-${relayed ? "r" : ""}cold${i}`, {}, relayed, launcher);
          if (i > 0) xs.push(s.coldMs);
          await s.client.close();
        }
        return stats(xs);
      };
      out.set("MCP cold start to initialize (in-process)", await cold(false));
      out.set(`MCP cold start to initialize (${via})`, await cold(true));
    }

    if (ONLY.has("rss")) {
      await sleep(3000);
      out.set("RSS idle in-process MCP server (MB)", { mb: await rssMb(a.pid) });
      out.set("RSS daemon after the run (MB)", { mb: await rssMb(daemon.pid!) });
    }
  } finally {
    for (const c of clients) await c.close().catch(() => {});
    for (const c of children) c.kill("SIGTERM");
    for (const o of others) o.c.kill("SIGTERM");
    await Promise.race([Promise.all(others.map((o) => o.exited)), sleep(3000)]);
    if (daemon) await new Promise((r) => { if (daemon!.exitCode !== null) r(null); else { daemon!.once("exit", r); setTimeout(r, 3000); } });
    inbox.server.close();
    rmSync(w.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  return out;
}

const fmt = (r: Result | undefined) => !r ? "n/a" : "na" in r ? "n/a" : "mb" in r ? `${r.mb.toFixed(1)} MB` : `${r.p50.toFixed(1)} / ${r.p95.toFixed(1)}`;
const maxOf = (r: Result | undefined) => !r || !("p95" in r) ? "" : `${r.p99.toFixed(1)} / ${r.max.toFixed(1)}`;
function speedup(base: Result | undefined, cur: Result | undefined) {
  if (!base || !cur || "na" in base || "na" in cur) return "n/a";
  if ("mb" in base && "mb" in cur) { const x = cur.mb / base.mb; return x >= 1.05 ? `${x.toFixed(2)}x larger` : x <= 0.95 ? `${(1 / x).toFixed(2)}x smaller` : "no change"; }
  if (!("p50" in base) || !("p50" in cur)) return "n/a";
  const x = base.p50 / cur.p50;
  return x >= 1.05 ? `${x.toFixed(2)}x faster` : x <= 0.95 ? `${(1 / x).toFixed(2)}x slower` : "no change";
}

async function main() {
  const current = build("current", REPO), basePkg = arg("baseline");
  if (!existsSync(join(REPO, "dist", "cli.js"))) throw new Error("dist/ is missing: run npm run build");
  const baseline = basePkg ? build("baseline", resolve(basePkg)) : null;
  const curRes = await measure(current, true);
  const baseRes = baseline ? await measure(baseline, existsSync(join(baseline.lib, "daemon-rpc.js"))) : new Map<string, Result>();
  const rows = [...new Set([...curRes.keys(), ...baseRes.keys()])];
  const lines = [
    `Measured ${new Date().toISOString().slice(0, 16).replace("T", " ")}Z${SEED ? ` on a store seeded with ${SEED} 1 KiB messages` : ""}${OTHERS ? ` with ${OTHERS} other live sessions` : ""}${IDLE ? `, ${IDLE} ms idle before each e2e trial` : ""}${GAP ? `, ${GAP} ms quiet before each pooled MBXRPC1 call (outside its time)` : ""} on ${cpus()[0]?.model ?? "?"} (${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB), ${process.platform} ${process.arch}, node ${process.version}, load average ${loadavg().map((x) => x.toFixed(2)).join(" ")}; N=${N} timed runs per flow after ${WARMUP} warm-up runs. Times in ms.`,
    "",
    `| Flow | Baseline ${baseline?.version ?? "(none)"} p50 / p95 | Current ${current.version} p50 / p95 | Current p99 / max | Speedup (p50) |`,
    "|---|---|---|---|---|",
    ...rows.map((k) => `| ${k} | ${fmt(baseRes.get(k))} | ${fmt(curRes.get(k))} | ${maxOf(curRes.get(k))} | ${speedup(baseRes.get(k), curRes.get(k))} |`),
  ];
  if (stageSamples.size) {
    // A stage a sample never reached counts 0 for it, so each column's p50 rows describe the same samples.
    const rowsOf = [...stageSamples.keys()], names = [...new Set(rowsOf.flatMap((r) => [...stageSamples.get(r)!.keys()]))];
    const cell = (r: string, k: string) => { const xs = stageSamples.get(r)!.get(k); if (!xs) return "-"; const s = stats(Array.from({ length: N }, (_, i) => xs[i] ?? 0)); return `${s.p50.toFixed(2)} / ${s.p95.toFixed(2)}`; };
    lines.push("", `Stages of the MBXRPC1 sends and inbox reads (MBX_RPC_STAGES=1), p50 / p95 ms per stage; a stage's p50s need not add up to the row's.`, "",
      `| Stage | ${rowsOf.join(" | ")} |`, `|---|${rowsOf.map(() => "---|").join("")}`, ...names.map((k) => `| ${k} | ${rowsOf.map((r) => cell(r, k)).join(" | ")} |`));
  }
  if (clientSamples.size) {
    // T966: the same calls seen from the client, p50 / p95 / p99 per segment (a segment's percentiles need not add up to the total's).
    const rowsOf = [...clientSamples.keys()], names = [...new Set(rowsOf.flatMap((r) => [...clientSamples.get(r)!.keys()]))];
    const cell = (r: string, k: string) => { const xs = clientSamples.get(r)!.get(k); if (!xs) return "-"; const s = stats(xs.filter((x) => x !== undefined)); return `${s.p50.toFixed(3)} / ${s.p95.toFixed(3)} / ${s.p99.toFixed(3)}`; };
    lines.push("", `Client side of the pooled MBXRPC1 calls (one persistent connection; wire marks on the host's monotonic clock), p50 / p95 / p99 ms.`, "",
      `| Segment | ${rowsOf.join(" | ")} |`, `|---|${rowsOf.map(() => "---|").join("")}`, ...names.map((k) => `| ${k} | ${rowsOf.map((r) => cell(r, k)).join(" | ")} |`));
  }
  if (clientSamples.size) {
    // T966: the slowest calls of each pooled row and where their time went (the largest stages and wire segments of that call).
    lines.push("", "Slowest pooled MBXRPC1 calls (--stages): sample number, client total, then that call's largest stages and segments, ms.", "");
    for (const [row, segs] of clientSamples) {
      const totals = segs.get("client total") ?? [], st = stageSamples.get(row);
      const worst = totals.map((ms, i) => ({ ms, i })).filter((x) => x.ms !== undefined).sort((x, y) => y.ms - x.ms).slice(0, 3);
      // T1092: the daemon's span less its stages is time no stage saw (a queue before the request ran, or after its answer).
      const unstaged = (i: number) => Math.max(0, (segs.get("daemon: line to answer")?.[i] ?? 0) - [...(st ?? new Map<string, number[]>()).values()].reduce((a, xs) => a + (xs[i] ?? 0), 0));
      const parts = (i: number) => [...[...(st ?? new Map()), ...segs].filter(([k]) => k !== "client total" && k !== "daemon: line to answer")
        .map(([k, xs]) => [k, xs[i] ?? 0] as const), ...(segs.has("daemon: line to answer") ? [["daemon: outside its stages", unstaged(i)] as const] : [])].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${k} ${v.toFixed(2)}`).join("; ");
      lines.push(`- ${row}: ${worst.map((w) => `#${w.i} ${w.ms.toFixed(1)} (${parts(w.i)})`).join(" | ")}`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
  const json = arg("json");
  // T1092: --stages also writes every timed call's stages and client segments, row by row, so one stalled call can be read whole.
  const calls = Object.fromEntries([...new Set([...stageSamples.keys(), ...clientSamples.keys()])].map((row) => [row, Array.from({ length: N }, (_, i) =>
    Object.fromEntries([...(stageSamples.get(row) ?? []), ...(clientSamples.get(row) ?? [])].filter(([, xs]) => xs[i] !== undefined).map(([k, xs]) => [k, xs[i]])))]));
  if (json) writeFileSync(json, JSON.stringify({ baseline: Object.fromEntries(baseRes), current: Object.fromEntries(curRes), ...(STAGES ? { calls } : {}) }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
