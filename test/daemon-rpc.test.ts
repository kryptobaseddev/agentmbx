// T929: MBXRPC1 on the daemon's control socket answers the CLI's --json data, for the caller its peer credentials name.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test } from "node:test";
import threads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope, signEnvelope } from "../src/envelope.ts";
import { readSessionTaint, relayHistory, writeSessionTaint, type SessionTaintHop } from "../src/session-taint.ts";
import { humanPromptKey } from "../src/wake.ts";
import { noteProject } from "../src/registry.ts";
import { setSessionPresence } from "../src/presence.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { version } from "../src/version.ts";
import { encodeAnswer, encodeOnWorker, parseRpcLine, RPC_DEADLINE_MAX_MS, RPC_INFLIGHT_MAX, RPC_WORKER_START_MS, RPC_VERBS, rpcSeams, startRpcHost, type RpcResponse } from "../src/daemon-rpc.ts";
import { createConnection as connectTo, createServer, type Socket } from "node:net";
import { procReadSeams, ProcView, withProcView, type FreshRead } from "../src/proc.ts";
import { kernelReaderSeams, kernelReaderStats, _stopKernelReader } from "../src/proc-reader.ts";

/** What a fresh read of this process shows, injected at the platform-neutral reader (ps on macOS, /proc on Linux): self() gives
 *  the answer, undefined meaning the real read. fail() makes a read fail (every pid unknown); delayMs holds an async read. */
function injectReads(t: import("node:test").TestContext, o: { self?: () => FreshRead | undefined; fail?: () => boolean; delayMs?: () => number }) {
  const saved = { ...procReadSeams }, stats = { reads: 0 };
  const shape = (pids: number[], real: Map<number, FreshRead> | null) => {
    if (!real) return new Map(pids.map((p): [number, FreshRead] => [p, null]));
    const v = pids.includes(process.pid) ? o.self?.() : undefined;
    if (v !== undefined) real.set(process.pid, v);
    return real;
  };
  procReadSeams.readSync = (pids, ms) => { stats.reads++; return shape(pids, o.fail?.() ? null : saved.readSync(pids, ms)); };
  procReadSeams.readAsync = async (pids, ms) => {
    stats.reads++;
    const d = o.delayMs?.() ?? 0;
    if (d) await new Promise((r) => setTimeout(r, d));
    return shape(pids, o.fail?.() ? null : await saved.readAsync(pids, ms));
  };
  t.after(() => { Object.assign(procReadSeams, saved); });
  return stats;
}

const enc = (o: unknown) => `MBXRPC1 ${Buffer.from(JSON.stringify(o)).toString("base64")}\n`;

test("T966: an answer the worker serialized is the same line, byte for byte, as encoding the answer object", () => {
  const rows = Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, body: "x\u00e9\n\"q\"", n: i, none: null }));
  const answers: RpcResponse[] = [
    { v: 1, id: "r1", ok: true, data: { messages: rows } },
    { v: 1, id: 7, ok: false, error: { code: "E_BUSY", message: "busy", outcome: "none", fix: "retry later" } },
    { v: 1, id: null, ok: true, data: "agents\n", stages: { "worker: answer": 0.25, "send: sign envelope": 0.1 } },
  ];
  for (const r of answers) {
    const w = encodeOnWorker(r);
    assert.ok(!w.json.includes('"stages"'), "stages travel apart from the JSON text");
    assert.equal(encodeAnswer(w), encodeAnswer(r));
    const mono = { in: 1.5, out: 2.25 };
    assert.equal(encodeAnswer(w, mono), encodeAnswer(r, mono), "the stages-mode marks land in the same place");
    assert.deepEqual(JSON.parse(Buffer.from(encodeAnswer(w, mono).trim(), "base64").toString("utf8")), { ...r, mono });
  }
});

test("T1117: a worker that cannot be started answers E_RPC_WORKER; the request never rejects or hangs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-nostart-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // workerData that cannot be cloned makes the Worker constructor throw synchronously.
  const broken = new Proxy(node, { get: (o, k) => k === "host" ? () => "alpha" : Reflect.get(o, k, o) });
  const host = startRpcHost(broken, async () => process.pid);
  t.after(() => host.stop());
  const r = JSON.parse(Buffer.from(await host.answer(enc({ v: 1, id: "a", verb: "agents" }), {} as Socket), "base64").toString("utf8"));
  assert.deepEqual([r.id, r.ok, r.error.code, r.error.outcome], ["a", false, "E_RPC_WORKER", "none"]);
  await assert.rejects(host.backlog("a", "t", "p"), /could not be cloned/);
});

test("T1006: a stuck worker has one bounded startup, rejects overflow and yields to a fresh worker after backoff", { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-hung-")), node = new MbxNode(root, { host: "alpha" });
  const workers: threads.Worker[] = [];
  t.mock.method(threads, "Worker", class extends threads.Worker {
    constructor() { super("setInterval(() => {}, 1000)", { eval: true }); workers.push(this); }
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = startRpcHost(node, async () => null);
  t.after(() => {
    host.stop();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    node.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const backlog = () => host.backlog("reader", "token", root).catch(e => e.code);
  const rpc = async (verb: string) => JSON.parse(Buffer.from(await host.answer(enc({ v: 1, id: 1, verb }), {} as Socket), "base64").toString());
  const first = backlog();
  const exited = new Promise<void>(resolve => workers[0].once("exit", () => resolve()));
  t.mock.timers.tick(RPC_WORKER_START_MS - 1);
  const late = Array.from({ length: RPC_INFLIGHT_MAX - 1 }, backlog);
  assert.equal(await Promise.race([backlog(), new Promise(resolve => setImmediate(resolve))]), "E_BUSY");
  const posted = t.mock.method(workers[0], "postMessage");
  const queued = rpc("agents");
  t.mock.timers.tick(1);
  assert.deepEqual(await Promise.all([first, ...late]), Array(RPC_INFLIGHT_MAX).fill("E_RPC_WORKER"));
  const { error } = await queued;
  assert.deepEqual([error.code, error.outcome], ["E_RPC_WORKER", "none"]);
  const job = posted.mock.calls[0].arguments[0] as { flag: SharedArrayBuffer };
  assert.equal(Atomics.load(new Int32Array(job.flag), 0), 2, "queued work is cancelled before worker teardown");
  await exited;
  assert.equal(await backlog(), "E_RPC_WORKER");
  assert.equal((await rpc("agents")).error.code, "E_RPC_WORKER");
  assert.equal((await rpc("rpc.methods")).ok, true);
  assert.equal(workers.length, 1);
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal((await rpc("agents")).ok, true);
});

test("T1068 T1155: rpc.methods lists the protocol and each method's version with no peer lookup; an unknown method is E_RPC_METHOD naming the daemon version", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-methods-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  let lookups = 0;
  const host = startRpcHost(node, async () => { lookups++; return null; }, { inline: true });
  t.after(() => host.stop());
  const call = async (verb: string) => JSON.parse(Buffer.from(await host.answer(enc({ v: 1, id: verb, verb }), {} as Socket), "base64").toString("utf8")) as
    { id: string; ok: boolean; data?: { agentmbx: string; rpc: number; rpc_revision: number; methods: { name: string; version: number; args: string[] }[] }; error?: { code: string; message: string; outcome: string; fix?: string } };
  const m = await call("rpc.methods");
  assert.equal(m.ok, true, JSON.stringify(m.error));
  assert.equal(m.id, "rpc.methods");
  assert.deepEqual([m.data!.agentmbx, m.data!.rpc, m.data!.rpc_revision], [version(), 1, 7]);
  assert.deepEqual(Object.fromEntries(m.data!.methods.map(x => [x.name, x.version])), {
    version: 1, send: 4, inbox: 1, status: 2, "identity.list": 1, "identity.claim": 1, "identity.release": 1,
    "identity.result": 1, agents: 1, "search.tasks": 1, "rpc.methods": 1, "task.threads": 1, "session.join": 1,
    read: 1, reply: 1, ack: 1,
  });
  assert.deepEqual(m.data!.methods.map((x) => x.name), [...RPC_VERBS]);
  // T1162: each method lists its arguments, so a client sees an optional one before it uses it.
  const sendArgs = m.data!.methods.find((x) => x.name === "send")!.args;
  for (const arg of ["to", "new_mailbox", "mailbox_lifetime", "mailbox_role", "mailbox_task"]) assert.ok(sendArgs.includes(arg), arg);
  assert.deepEqual(m.data!.methods.find((x) => x.name === "agents")!.args, []);
  assert.ok(m.data!.methods.every((x) => Number.isSafeInteger(x.version) && x.version >= 1));
  assert.ok(m.data!.methods.some((x) => x.name === "rpc.methods"));
  const u = await call("mail.send");
  assert.deepEqual([u.id, u.ok, u.error!.code, u.error!.outcome], ["mail.send", false, "E_RPC_METHOD", "none"]);
  assert.ok(u.error!.message.includes(`agentmbx ${version()}`), u.error!.message);
  assert.match(u.error!.fix ?? "", /rpc\.methods/);
  assert.equal(lookups, 0, "neither needs the caller's peer proof or a lease");
});

test("parseRpcLine refuses bad input with outcome none before anything runs", () => {
  const code = (line: string) => { try { parseRpcLine(line); return "parsed"; } catch (e) { return (e as { rpc: { error: { code: string; outcome: string } } }).rpc.error.code; } };
  assert.equal(code("MBXRPC1 !!!"), "E_RPC_MALFORMED");
  assert.equal(code(`MBXRPC1 ${Buffer.from("[1]").toString("base64")}`), "E_RPC_MALFORMED");
  assert.equal(code(`MBXRPC1 ${Buffer.from("{nope").toString("base64")}`), "E_RPC_MALFORMED");
  assert.equal(code(enc({ v: 2, id: 1, verb: "version" })), "E_RPC_VERSION");
  assert.equal(code(enc({ v: 1, id: 1, verb: "rm -rf" })), "E_RPC_METHOD");
  assert.equal(code(enc({ v: 1, id: 1, verb: "inbox", args: { pid: 1 } })), "E_RPC_ARGS", "the caller pid is never an argument");
  assert.equal(code(enc({ v: 1, id: 1, verb: "send", args: { tasks: "T1" } })), "E_RPC_ARGS");
  assert.equal(code(enc({ v: 1, id: 1, verb: "inbox", args: { limit: "5" } })), "E_RPC_ARGS");
  assert.equal(code(enc({ v: 1, id: 1, verb: "inbox", deadline_ms: 0 })), "E_RPC_ARGS");
  assert.equal(parseRpcLine(enc({ v: 1, id: "a", verb: "inbox", deadline_ms: 10 ** 9 })).deadline_ms, RPC_DEADLINE_MAX_MS);
});

// A stand-in for CLEO: one process that both calls the socket and spawns the CLI, so both act for the same caller.
const CALLER = `
import { createConnection } from "node:net";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
const [sock, bin] = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  const reply = (o) => process.stdout.write(JSON.stringify({ seq: m.seq, ...o }) + "\\n");
  if (m.rpc !== undefined) {
    const c = createConnection(sock); let out = "";
    c.on("data", (d) => { out += d; }); c.on("end", () => reply({ out })); c.on("error", (e) => reply({ out, error: e.message }));
    c.end(m.rpc);
  } else execFile(process.execPath, [bin, ...m.cli], { env: process.env, maxBuffer: 16 << 20 }, (e, stdout, stderr) => reply({ code: e ? e.code : 0, stdout, stderr }));
}`;

// T1038: on Linux too, with no lsof anywhere in the daemon (the seam points at nothing, so any lsof call would refuse the caller).
test("T1157 T1155 T1160: MBXRPC1 serves every verb with the CLI's --json data for the peer's own lease", { skip: process.platform !== "darwin" && process.platform !== "linux" }, async (t) => {
  if (process.platform === "linux") {
    const { peerSeams } = await import("../src/mcp-relay.ts"), saved = peerSeams.lsof;
    peerSeams.lsof = "/nonexistent/lsof";
    t.after(() => { peerSeams.lsof = saved; });
  }
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-")), home = join(root, "mail"), launcher = join(root, "agentmbx"), project = join(root, "proj");
  mkdirSync(project);
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  writeFileSync(join(root, "caller.mjs"), CALLER);
  const node = new MbxNode(home, { host: "alpha" });
  node.registerAgent("peer");
  const relay = startMcpRelay(node);
  const client = new Client({ name: "rpc-test", version: "1" });
  const iso = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg", "config"), XDG_DATA_HOME: join(root, "xdg", "data"), XDG_STATE_HOME: join(root, "xdg", "state"),
    CLAUDE_CONFIG_DIR: join(root, "claude"), MBX_HOME: home, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" };
  let caller: ChildProcessWithoutNullStreams | undefined;
  t.after(async () => { caller?.kill(); await client.close().catch(() => {}); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, ...iso, MBX_MCP_RELAY: "1", MBX_AGENT: "relayed", MBX_CLI: "claude" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], cwd: root, env, stderr: "ignore" }));
  await client.callTool({ name: "mbx_whoami", arguments: {} });
  const lease = node.store.db.prepare("SELECT cli, session_id FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get() as { cli: string; session_id: string };
  assert.equal(lease.cli, "claude");

  const callerEnv = { ...process.env, ...iso } as Record<string, string>;
  delete callerEnv.MBX_AGENT;
  caller = spawn(process.execPath, [join(root, "caller.mjs"), join(home, "mcp.sock"), resolve("bin/agentmbx.js")], { env: callerEnv, cwd: project });
  const replies = new Map<number, (v: Record<string, unknown>) => void>();
  createInterface({ input: caller.stdout }).on("line", (l) => { const r = JSON.parse(l) as { seq: number }; replies.get(r.seq)?.(r); });
  let seq = 0;
  const ask = (m: Record<string, unknown>) => new Promise<Record<string, unknown>>((res) => { const s = ++seq; replies.set(s, res); caller!.stdin.write(JSON.stringify({ seq: s, ...m }) + "\n"); });
  type Res = { v: number; id: unknown; ok: boolean; data?: unknown; error?: { code: string; message: string; outcome: string; fix?: string } };
  const rpc = async (verb: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<Res> => {
    const r = await ask({ rpc: enc({ v: 1, id: `${verb}-${seq}`, verb, args, deadline_ms: 6000, ...extra }) });
    assert.match(r.out as string, /^[A-Za-z0-9+/]+={0,2}\n$/, `one base64 line: ${JSON.stringify(r)}`);
    return JSON.parse(Buffer.from(r.out as string, "base64").toString("utf8")) as Res;
  };
  const cli = async (...args: string[]) => { const r = await ask({ cli: args }) as { code: number; stdout: string; stderr: string }; return r; };
  const cliJson = async (...args: string[]) => { const r = await cli(...args); assert.equal(r.code, 0, r.stderr); return JSON.parse(r.stdout) as unknown; };
  const data = (r: Res) => { assert.equal(r.ok, true, JSON.stringify(r.error)); return r.data; };

  // version
  const v = data(await rpc("version")) as { agentmbx: string; rpc: number[]; verbs: string[] };
  assert.deepEqual(v.rpc, [1]);
  assert.deepEqual(v.verbs, [...RPC_VERBS]);
  const m = data(await rpc("rpc.methods")) as { agentmbx: string; methods: { name: string }[] };
  assert.deepEqual([m.agentmbx, m.methods.map((x) => x.name)], [v.agentmbx, v.verbs]);
  assert.match((await cli("--version")).stdout, new RegExp(`agentmbx ${v.agentmbx.replace(/\./g, "\\.")} `));

  // send: the RPC and the CLI answer the same shape; a retry with the same key answers the original id, identically both ways.
  const sendArgs = { as: "relayed", to: "peer", subject: "hi", body: "hello", kind: "message" };
  const first = data(await rpc("send", { ...sendArgs, idempotency_key: "k-rpc" })) as Record<string, unknown>;
  const viaCli = await cliJson("send", "--as", "relayed", "--to", "peer", "--subject", "hi", "-m", "hello", "--kind", "message", "--idempotency-key", "k-cli", "--json") as Record<string, unknown>;
  const shape = (o: Record<string, unknown>) => JSON.stringify({ ...o, id: "", thread: "", ref: "", recipients: (o.recipients as unknown[]).length });
  assert.equal(shape(first), shape(viaCli));
  const again = data(await rpc("send", { ...sendArgs, idempotency_key: "k-rpc" })) as Record<string, unknown>;
  assert.equal(again.id, first.id);
  assert.equal(again.duplicate, true);
  assert.deepEqual(again, await cliJson("send", "--as", "relayed", "--to", "peer", "--subject", "hi", "-m", "hello", "--idempotency-key", "k-rpc", "--json"));

  // T1084: a scratch MCP cwd must not mask the sender's binding. A second binding requires a choice.
  const scope = (name: string, id: string) => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".cleo"), { recursive: true });
    writeFileSync(join(dir, ".cleo", "project-id"), id);
    node.bindSession({ agent: name, cli: "grok", session_id: name, pid: process.pid, cwd: dir });
    setSessionPresence(node, { cli: "grok", sessionId: name, task: "T33" });
    noteProject(node.store, name, dir, true);
    noteProject(node.store, "relayed", dir, true);
    return dir;
  };
  const east = scope("east", "oak-001");
  const task = { to: ["task:T33"], subject: "progress", body: "T33" };
  const mcpSend = async (project?: string) => {
    const r = await client.callTool({ name: "mbx_send", arguments: { ...task, project } });
    assert.ok(!r.isError, JSON.stringify(r.content));
  };
  await mcpSend();
  assert.equal(node.inbox("east").length, 1);
  scope("west", "elm-002");
  assert.equal((await rpc("send", { ...task, as: "relayed" })).error?.code, "TASK_PROJECT_AMBIGUOUS");
  assert.equal((await rpc("send", { ...task, as: "relayed", project: "./relative" })).error?.code, "TASK_PROJECT_MISMATCH");
  data(await rpc("send", { ...task, as: "relayed", project: "elm-002" }));
  assert.deepEqual([node.inbox("east").length, node.inbox("west").length], [1, 1]);
  await cliJson("send", "--as", "relayed", "--to", "task:T33", "--subject", "progress", "-m", "T33", "--project", east, "--json");
  assert.deepEqual([node.inbox("east").length, node.inbox("west").length], [2, 1]);
  await mcpSend("elm-002");
  assert.deepEqual([node.inbox("east").length, node.inbox("west").length], [2, 2]);

  // mail for the caller, then the read verbs: byte-identical data.
  node.send({ from: "peer", to: ["relayed"], subject: "T7 for you", body: "about T7", kind: "request", needs_reply: true, refs: [] } as unknown as Parameters<MbxNode["send"]>[0]);
  assert.deepEqual(data(await rpc("inbox", { as: "relayed" })), await cliJson("inbox", "--as", "relayed", "--json"));
  assert.deepEqual(data(await rpc("inbox", { as: "relayed", all: true, limit: 5, needs_reply: true })), await cliJson("inbox", "--as", "relayed", "--all", "--limit", "5", "--needs-reply", "--json"));
  assert.deepEqual(data(await rpc("status", { cli: "claude" })), await cliJson("status", "--cli", "claude", "--json", "--schema", "mbx.status/v1"));
  assert.deepEqual(data(await rpc("status", { cli: "claude", session: lease.session_id })),
    await cliJson("status", "--cli", "claude", "--session", lease.session_id, "--json", "--schema", "mbx.status/v1"));
  // T1157: the exact JSON the status command prints, including key order and the pid-only null session.
  for (const session of [lease.session_id, undefined]) {
    const schema = "mbx.status/v2";
    const snapshot = data(await rpc("status", { cli: "claude", session, schema }));
    const printed = await cli("status", "--cli", "claude", ...(session ? ["--session", session] : []), "--json", "--schema", schema);
    assert.equal(printed.code, 0, printed.stderr);
    assert.equal(JSON.stringify(snapshot, null, 2) + "\n", printed.stdout);
  }
  assert.deepEqual(data(await rpc("status", { cli: "claude", schema: "mbx.status/v1" })), data(await rpc("status", { cli: "claude" })));
  const unknown = await rpc("status", { cli: "claude", schema: "mbx.status/v3" });
  assert.deepEqual([unknown.error?.code, unknown.error?.outcome], ["USAGE_ERROR", "none"]);
  assert.match(unknown.error!.message, /mbx\.status\/v1.*mbx\.status\/v2/);
  // identity list stamps the time it looked (observed_at); everything else is the same snapshot.
  const observed = (o: unknown) => ({ ...(o as Record<string, unknown>), observed_at: typeof (o as { observed_at?: unknown }).observed_at });
  assert.deepEqual(observed(data(await rpc("identity.list", { all: true }))), observed(await cliJson("identity", "list", "--all", "--json")));
  assert.deepEqual(observed(data(await rpc("identity.list", { project }))), observed(await cliJson("identity", "list", "--project", project, "--json")));
  assert.equal(data(await rpc("agents")), (await cli("agents")).stdout);
  assert.deepEqual(data(await rpc("search.tasks", { as: "relayed", tasks: "T7,T8", project })),
    await cliJson("search", "--as", "relayed", "--tasks", "T7,T8", "--project", project, "--json"));
  // T1067: task.threads, for the same proven caller: its own T7 thread, never another agent's private one.
  const hidden = node.send({ from: "peer", to: ["stranger"], subject: "T7 private", body: "about T7", kind: "message" } as unknown as Parameters<MbxNode["send"]>[0]).envelope;
  const threads = data(await rpc("task.threads", { as: "relayed", task: "T7", limit: 5 })) as { task: string; threads: { id: string; subject: string; messages: number; unread: number; last_activity: string }[]; next_cursor: string | null };
  assert.deepEqual([threads.task, threads.threads.map((x) => [x.subject, x.messages, x.unread]), threads.next_cursor], ["T7", [["T7 for you", 1, 1]], null]);
  assert.ok(!threads.threads.some((x) => x.id === hidden.thread));
  assert.equal((await rpc("task.threads", { as: "relayed", task: "T7", limit: 500 })).error?.code, "USAGE_ERROR");
  assert.equal((await rpc("task.threads", { as: "peer", task: "T7" })).ok, false, "another mailbox without its lease is refused");

  // T1160: a CLI read survives its process. The next CLI, socket worker and MCP client all see the same chain.
  node.registerAgent("third");
  const source = node.send({ from: "peer", to: ["relayed"], subject: "chain", body: "handoff", hop: 5 }).envelope;
  const opened = await cli("read", source.id, "--as", "relayed");
  assert.equal(opened.code, 0, opened.stderr);
  const hop = (result: unknown) => JSON.parse(node.message((result as { id: string }).id)!.envelope).meta.hop ?? 0;
  const onward = { ...sendArgs, to: "third" };
  const cliSend = (to: string, ...extra: string[]) => cliJson("send", "--as", "relayed", "--to", to, "--subject", "relay", "-m", "ok", "--json", ...extra);
  assert.equal(hop(await cliSend("third")), 6);
  assert.equal(hop(data(await rpc("send", onward))), 6);
  const mcpSent = await client.callTool({ name: "mbx_send", arguments: { to: ["third"], subject: "relay", body: "ok" } });
  assert.equal(hop(mcpSent.structuredContent), 6);
  assert.equal(hop(data(await rpc("reply", { id: source.id, body: "ok", idempotency_key: "chain" }))), 0);
  assert.equal(hop(await cliSend("peer", "--reply-to", source.id)), 0);
  const other = node.send({ from: "third", to: ["relayed"], subject: "other", body: "question" }).envelope;
  assert.equal(hop(data(await rpc("reply", { id: other.id, body: "ok", idempotency_key: "other" }))), 6);
  assert.equal(hop(await cliSend("third", "--reply-to", other.id)), 6);
  node.store.set(humanPromptKey("relayed"), new Date().toISOString());
  assert.equal(hop(data(await rpc("send", onward))), 0);
  assert.equal(hop(await cliSend("third")), 0);

  // T1155: compare the worker's restricted view with MCP for the same holder, then follow up on our own reply.
  const mail = node.send({ from: "peer", to: ["relayed"], subject: "review", body: "check this", kind: "request" }).envelope;
  const parent = { as: "relayed", id: mail.id };
  const mcpRead = await client.callTool({ name: "mbx_read", arguments: { ids: [mail.id], mode: "quarantine" } });
  const [expected] = (mcpRead.structuredContent as { messages: Record<string, unknown>[] }).messages;
  const { view } = data(await rpc("read", { ...parent, mode: "quarantine" })) as { view: Record<string, unknown> };
  assert.deepEqual([view.policy, view.summary, view.warning], [expected.policy, expected.summary, expected.warning]);
  const sent = data(await rpc("reply", { ...parent, body: "done", idempotency_key: "review" })) as { id: string };
  const follow = data(await rpc("reply", { id: sent.id, body: "details", idempotency_key: "details" })) as { id: string };
  const row = node.read(follow.id, "peer");
  assert.deepEqual([row.thread, row.reply_to, row.subject], [mail.thread, sent.id, "Re: review"]);
  assert.deepEqual(data(await rpc("ack", parent)), { acked: [mail.id], warning: null });
  assert.equal(readSessionTaint(node.store, lease.cli, lease.session_id), null);
  const rootTime = Date.now() - 1000;
  const seed = () => {
    node.store.set(`relay-depth:claude:${encodeURIComponent(lease.session_id)}`, "[]");
    writeSessionTaint(node.store, { v: 1, cli: lease.cli, session_id: lease.session_id, root: rootTime,
      from: "peer@alpha", id: mail.id, how: "malformed", relay_depth: [] });
  };
  const record = () => {
    const taint = readSessionTaint(node.store, lease.cli, lease.session_id)!;
    assert.deepEqual(taint.relay_depth, [], "T754: reads do not populate the external fence with relay history");
    const hops = relayHistory(node.store, lease.cli, lease.session_id, Date.now(), 0);
    return { taint, hops: hops.map(({ at, ...hop }) => hop) };
  };
  for (const mode of ["metadata", "quarantine", "full"]) {
    seed();
    const answer = data(await rpc("read", { ...parent, mode })) as { text: string; view: Record<string, unknown> };
    const actual = record();
    assert.equal(actual.hops[0]?.id, mode === "metadata" ? undefined : mail.id);
    seed();
    const printed = await cli("read", mail.id, "--as", "relayed", "--mode", mode);
    assert.equal(printed.code, 0, printed.stderr);
    assert.deepEqual(actual, record(), `CLI ${mode}`);
    seed();
    const result = await client.callTool({ name: "mbx_read", arguments: { ids: [mail.id], mode } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.deepEqual(actual, record(), `MCP ${mode}`);
    if (mode === "full") {
      const header = (s: string) => s.match(/\ntrust: [^\n]+\npolicy: [^\n]+/)?.[0];
      assert.ok(header(answer.text));
      assert.equal(header(printed.stdout), header(answer.text));
      assert.equal(header((result.content as { text: string }[])[0].text), header(answer.text));
    } else {
      const fields = (v: Record<string, unknown>) => [v.policy, v.summary, v.warning];
      assert.deepEqual(fields(JSON.parse(printed.stdout)), fields(answer.view));
      assert.deepEqual(fields((result.structuredContent as { messages: Record<string, unknown>[] }).messages[0]), fields(answer.view));
    }
  }

  // identity release / claim through the session's MCP holder: same receipt both ways (ids and times aside).
  const receipt = (o: unknown) => { const r = o as Record<string, unknown>; return JSON.stringify({ action: r.action, name: r.name, status: r.status, outcome: r.outcome, keys: Object.keys(r).sort() }); };
  const sel = { cli: "claude", session: lease.session_id };
  const relRpc = data(await rpc("identity.release", sel));
  const request_id = (relRpc as { id: string }).id;
  assert.deepEqual(data(await rpc("identity.result", { request_id })), relRpc);
  assert.deepEqual(data(await rpc("identity.result", { request_id: "35c96ac0-eecd-43ef-b55c-d8f1c2a7c584" })), { status: "missing", id: "35c96ac0-eecd-43ef-b55c-d8f1c2a7c584" });
  const claimCli = await cliJson("identity", "claim", "relayed", "--cli", "claude", "--session", lease.session_id, "--json");
  const relCli = await cliJson("identity", "release", "--cli", "claude", "--session", lease.session_id, "--json");
  const claimRpc = data(await rpc("identity.claim", { ...sel, name: "relayed" }));
  assert.equal(receipt(relRpc), receipt(relCli));
  assert.equal(receipt(claimRpc), receipt(claimCli));
  assert.equal((relRpc as { requester_pid: number }).requester_pid, caller.pid, "the requester is the socket's peer");

  // Security: another agent's mailbox without its lease is refused exactly as the CLI refuses it, and nothing is sent.
  const before = (node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n;
  const stolen = await rpc("inbox", { as: "peer" });
  const stolenCli = await cli("inbox", "--as", "peer", "--json");
  assert.equal(stolen.ok, false);
  assert.equal(stolen.error!.outcome, "none");
  assert.notEqual(stolenCli.code, 0);
  assert.equal(`agentmbx: ${stolen.error!.message}`.replace(/\s+/g, " "), stolenCli.stderr.trim());
  const forged = await rpc("send", { as: "peer", to: "relayed", subject: "forged", body: "x" });
  assert.equal(forged.ok, false);
  assert.match(forged.error!.code, /^IDENTITY_/);
  assert.equal(forged.error!.outcome, "none");

  // Bad input never runs anything.
  for (const [line, want] of [["MBXRPC1 %%%\n", "E_RPC_MALFORMED"], [enc({ v: 9, id: 1, verb: "send", args: sendArgs }), "E_RPC_VERSION"],
    [enc({ v: 1, id: 1, verb: "send.all", args: sendArgs }), "E_RPC_METHOD"], [enc({ v: 1, id: 1, verb: "send", args: { ...sendArgs, pid: 1 } }), "E_RPC_ARGS"],
    [`MBXRPC1 ${"A".repeat((1 << 20) + 8)}\n`, "E_RPC_TOO_LARGE"]] as const) {
    const r = JSON.parse(Buffer.from((await ask({ rpc: line })).out as string, "base64").toString("utf8")) as Res;
    assert.equal(r.ok, false);
    assert.equal(r.error!.code, want);
    assert.equal(r.error!.outcome, "none");
  }
  assert.equal((node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, before, "no refused request wrote a message");

  // A busy store: E_BUSY with outcome none, and nothing written.
  const locker = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE"); process.stdout.write("locked\\n"); setTimeout(() => { db.exec("COMMIT"); db.close(); }, 6000);`, join(home, "mbx.db")]);
  // The exit promise exists from the spawn, so an exit during the RPC rounds below is never missed (a late once("exit") hung the file).
  const lockerExited = new Promise<void>((res) => { locker.once("exit", () => res()); locker.once("error", () => res()); });
  t.after(() => { if (locker.exitCode === null && locker.signalCode === null) locker.kill("SIGKILL"); });
  await new Promise<void>((res, rej) => {
    locker.stdout.once("data", () => res());
    void lockerExited.then(() => rej(new Error(`the store locker exited before it held the lock (code ${locker.exitCode})`)));
  });
  // Repeated calls, and calls queued behind one another, each answer E_BUSY/none inside their own 1000 ms deadline. The daemon
  // answers RPC_ANSWER_MARGIN_MS before the deadline from its receipt; the time measured here also carries the caller process's
  // relay and connect, so it gets a bounded slack (T960: 1019 ms on a loaded macOS runner); a call that waited out the one before
  // it (store waits end 250 ms before the deadline) would still answer after 1.5 s.
  const BUSY_SLACK_MS = 400;
  const timed = async (key: string) => { const t0 = Date.now(), r = await rpc("send", { ...sendArgs, idempotency_key: key }, { deadline_ms: 1000 }); return { r, ms: Date.now() - t0 }; };
  const busyCalls = [await timed("k-busy"), await timed("k-busy-2"), await timed("k-busy-3"), ...await Promise.all([timed("k-busy-4"), timed("k-busy-5")])];
  // Bounded teardown: the locker commits after 6 s; past 15 s it is killed by its own handle.
  const killAt = setTimeout(() => locker.kill("SIGKILL"), 15_000);
  await lockerExited;
  clearTimeout(killAt);
  for (const { r, ms } of busyCalls) {
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.deepEqual([r.error!.code, r.error!.outcome], ["E_BUSY", "none"], JSON.stringify(r.error));
    assert.ok(ms < 1000 + BUSY_SLACK_MS, `answered after ${ms} ms`);
  }
  assert.equal((node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, before);
  for (const k of ["k-busy", "k-busy-2", "k-busy-3", "k-busy-4", "k-busy-5"]) assert.equal(node.store.get(`idem:relayed:${k}`), undefined);

  // T1160: the provider first names this conversation, then switches conversations in the same process.
  assert.match(lease.session_id, /^mcp-/);
  const sessions = join(iso.CLAUDE_CONFIG_DIR, "sessions");
  mkdirSync(sessions, { recursive: true });
  const followProvider = async (sessionId: string) => {
    writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ sessionId }));
    await client.callTool({ name: "mbx_whoami", arguments: {} });
    assert.equal(node.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get()?.session_id, sessionId);
  };
  const readHop = async (depth: number) => {
    const { id } = node.send({ from: "peer", to: ["relayed"], subject: "handoff", body: "next", hop: depth }).envelope;
    const read = await client.callTool({ name: "mbx_read", arguments: { ids: [id] } });
    assert.ok(!read.isError, JSON.stringify(read.content));
  };
  const checkDepth = async (depth: number) => {
    const sent = await client.callTool({ name: "mbx_send", arguments: { to: ["third"], subject: "relay", body: "ok" } });
    assert.ok(!sent.isError, JSON.stringify(sent.content));
    assert.equal(hop(sent.structuredContent), depth, "MCP");
    assert.equal(hop(data(await rpc("send", onward))), depth, "RPC");
  };
  await readHop(5);
  await checkDepth(6);
  // A deeper read only the RPC client made is in the store alone: the move waits until the old history can be read.
  const deep = node.send({ from: "peer", to: ["relayed"], subject: "deeper", body: "next", hop: 9 }).envelope.id;
  assert.equal((await rpc("read", { id: deep })).ok, true);
  const get = node.store.get.bind(node.store), oldHistory = `relay-depth:claude:${lease.session_id}`;
  let refused = 0;
  const failing = t.mock.method(node.store, "get", (k: string) => {
    if (k === oldHistory) { refused++; throw new Error("history unavailable"); }
    return get(k);
  });
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ sessionId: "first" }));
  await client.callTool({ name: "mbx_whoami", arguments: {} }).catch(() => {});
  assert.ok(refused > 0, "the move read the old history");
  assert.equal(node.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='relayed' AND released_at IS NULL").get()?.session_id, lease.session_id);
  failing.mock.restore();
  await followProvider("first");
  await checkDepth(10);
  await followProvider("second");
  await checkDepth(0);
  await readHop(1);
  await checkDepth(2);
  await followProvider("first");
  await checkDepth(10);
});

// The caller is the provider parent itself (CLEO standalone, owning its MCP child): send succeeds with an explicit cli/session.
test("MBXRPC1 send works for a caller that owns its MCP child", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-owner-")), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  writeFileSync(join(root, "daemon.mjs"), `const { MbxNode } = await import(${JSON.stringify(resolve("src/node.ts"))});
const { startMcpRelay } = await import(${JSON.stringify(resolve("src/mcp-relay.ts"))});
const node = new MbxNode(process.env.MBX_HOME, { host: "alpha" }); node.registerAgent("peer"); startMcpRelay(node);
setTimeout(() => process.stdout.write("ready\\n"), 300); setInterval(() => {}, 1 << 30);`);
  const env = { ...process.env, MBX_HOME: home, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), XDG_DATA_HOME: join(root, "xdg"), MBX_NO_DESKTOP: "1" } as Record<string, string>;
  const daemon = spawn(process.execPath, [join(root, "daemon.mjs")], { env });
  const client = new Client({ name: "rpc-owner", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); daemon.kill(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await new Promise((res) => daemon.stdout.once("data", res));
  const mcpEnv: Record<string, string> = { ...env, MBX_MCP_RELAY: "1", MBX_AGENT: "owner", MBX_CLI: "claude" };
  delete mcpEnv.AGENTMBX_DEV;
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env: mcpEnv, stderr: "ignore" }));
  await client.callTool({ name: "mbx_whoami", arguments: {} });
  const probe = new MbxNode(home);
  const lease = probe.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='owner' AND released_at IS NULL").get() as { session_id: string };
  probe.close();
  const { createConnection } = await import("node:net");
  const out = await new Promise<string>((res, rej) => { const c = createConnection(join(home, "mcp.sock")); let o = "";
    c.on("data", (d) => { o += d; }); c.on("end", () => res(o)); c.on("error", rej);
    c.end(enc({ v: 1, id: 1, verb: "send", args: { as: "owner", cli: "claude", session: lease.session_id, to: "peer", subject: "hi", body: "x" }, deadline_ms: 6000 })); });
  const r = JSON.parse(Buffer.from(out, "base64").toString("utf8")) as { ok: boolean; data?: { id: string }; error?: unknown };
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.match(r.data!.id, /^[0-9A-Z]{26}$/);
});

// T950: the kernel's LOCAL_PEERPID names the process that last used the caller's end, with its birth in microseconds; without
// perl, or on a disconnected socket, it answers nothing (lsof answers instead).
const darwin = { skip: process.platform !== "darwin" };
/** A perl client of `path`: connects (after `waitS`), writes `line`, and with `fork` hands the fd to a child and exits first. */
const perlClient = (path: string, line: string, o: { fork?: boolean; waitS?: number } = {}) => spawn("/usr/bin/perl", ["-MIO::Socket::UNIX", "-e",
  `select(undef, undef, undef, ${o.waitS ?? 0}); my $s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die; $s->autoflush(1);
   ${o.fork ? "print $s $ARGV[1]; if (fork()) { exit 0 } sleep 3;" : "$| = 1; print STDOUT \"$$\\n\"; print $s $ARGV[1]; sleep 3;"}`, path, line], { stdio: ["ignore", "pipe", "ignore"] });
const unixServer = async (t: import("node:test").TestContext, onConn: (c: Socket, line: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-kpeer-")), path = join(root, "s.sock");
  const srv = createServer({ allowHalfOpen: true }, (c) => { let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.pause(); c.removeAllListeners("data"); onConn(c, b); } }); });
  await new Promise<void>((r) => srv.listen(path, r));
  t.after(() => { srv.close(); rmSync(root, { recursive: true, force: true }); });
  return path;
};

test("T950: kernelPeer names the live last user of the caller's end; no perl or a disconnected socket answers null", darwin, async (t) => {
  const { kernelPeer, peerSeams } = await import("../src/mcp-relay.ts");
  let seen!: (v: { k: Awaited<ReturnType<typeof kernelPeer>>; noPerl: unknown }) => void;
  const got = new Promise<{ k: Awaited<ReturnType<typeof kernelPeer>>; noPerl: unknown }>((r) => { seen = r; });
  const path = await unixServer(t, async (c) => {
    const k = await kernelPeer(c), saved = peerSeams.perl;
    peerSeams.perl = null;
    const noPerl = await kernelPeer(c).finally(() => { peerSeams.perl = saved; });
    c.destroy(); seen({ k, noPerl });
  });
  const client = perlClient(path, "hello\n");
  const pid = await new Promise<number>((r) => client.stdout.once("data", (d) => r(Number(String(d)))));
  const { k, noPerl } = await got;
  client.kill();
  assert.equal(k?.pid, pid);
  assert.ok(k!.bornUs <= Date.now() * 1000 && k!.bornUs > (Date.now() - 60_000) * 1000);
  assert.equal(noPerl, null);
  // Disconnected: the peer has closed, so the kernel has no peer to name.
  let closed!: (v: unknown) => void;
  const gone = new Promise<unknown>((r) => { closed = r; });
  const path2 = await unixServer(t, (c) => { setTimeout(async () => closed(await kernelPeer(c)), 300); });
  const bye = connectTo(path2); bye.write("bye\n", () => bye.destroy());
  assert.equal(await gone, null);
});

// The stale last_pid case: the kernel's candidate is a live process that no longer holds the peer end (as a reborn pid would be).
test("T950: a forked child keeps the fd: the kernel names a pid only when it holds the peer end, else nothing (lsof answers)", darwin, async (t) => {
  const { kernelPeer } = await import("../src/mcp-relay.ts");
  /** One connection from a perl `body` (with $s connected to $ARGV[0]); the kernel's answer and the pids the client printed. */
  const one = async (body: string) => {
    let seen!: (k: Awaited<ReturnType<typeof kernelPeer>>) => void;
    const got = new Promise<Awaited<ReturnType<typeof kernelPeer>>>((r) => { seen = r; });
    const path = await unixServer(t, (c) => setTimeout(async () => { seen(await kernelPeer(c)); c.destroy(); }, 300));
    const p = spawn("/usr/bin/perl", ["-MIO::Socket::UNIX", "-e", `$| = 1; my $s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die; $s->autoflush(1); ${body}`, path], { stdio: ["ignore", "pipe", "ignore"] });
    let out = ""; p.stdout.on("data", (d) => { out += d; });
    const k = await got;
    p.kill(); // the parent; a child sleeps out on its own
    return { k, pids: out.trim().split(/\s+/).map(Number) };
  };
  // The connector writes, forks a child that keeps the fd, closes its own copy and stays alive: last_pid names a live process
  // that does not hold the socket. Refused.
  const stale = await one(`print $s "x\\n"; my $k = fork(); if (!$k) { sleep 3; exit 0 } close($s); print "$$ $k\\n"; sleep 3;`);
  assert.equal(stale.pids.length, 2);
  assert.equal(stale.k, null);
  // The connector forks and exits; the child writes, so it is the last user and holds the fd: named.
  const child = await one(`if (fork()) { exit 0 } print "$$\\n"; print $s "x\\n"; sleep 3;`);
  assert.equal(child.k?.pid, child.pids[0]);
});

test("T950: after a kernel lookup the daemon's socket stays non-blocking: a peer that never reads cannot freeze the event loop", darwin, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-block-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "run.mjs"), `import { createServer } from "node:net"; import { spawn } from "node:child_process";
const { kernelPeer } = await import(${JSON.stringify(resolve("src/mcp-relay.ts"))});
const path = ${JSON.stringify(join(root, "s.sock"))};
const srv = createServer((c) => c.once("data", async () => {
  c.pause();
  const k = await kernelPeer(c);
  if (!k) { console.log("no kernel answer"); process.exit(1); }
  const at = Date.now(); let fired = 0;
  setTimeout(() => { fired = Date.now() - at; }, 20);
  c.write(Buffer.alloc(32 << 20)); // far past both socket buffers: blocking, this write never returns
  setTimeout(() => { console.log(fired > 0 && fired < 1000 ? "ok " + fired : "late " + fired); process.exit(0); }, 300);
}));
srv.listen(path, () => spawn("/usr/bin/perl", ["-MIO::Socket::UNIX", "-e", 'my $s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die; $s->autoflush(1); print $s "x\\n"; sleep 5;', path], { stdio: "ignore" }));
`);
  const child = spawn(process.execPath, [join(root, "run.mjs")], { stdio: ["ignore", "pipe", "pipe"], timeout: 8_000, killSignal: "SIGKILL" });
  let out = ""; child.stdout.on("data", (d) => { out += d; });
  const code = await new Promise<number | null>((r) => child.on("close", r));
  assert.match(out, /^ok \d+/, `event loop froze (exit ${code}): ${out}`);
});

test("T950: through the RPC host the kernel's pid is the caller; a pid claimed in the request is never read", darwin, async (t) => {
  const { kernelPeer } = await import("../src/mcp-relay.ts");
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-kclaim-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  let lsof = 0;
  const host = startRpcHost(node, async () => { lsof++; return null; }, { inline: true, kernelPeer });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const read: number[] = [], saved = { ...procReadSeams };
  procReadSeams.readAsync = async (pids, ms) => { read.push(...pids); return saved.readAsync(pids, ms); };
  t.after(() => { Object.assign(procReadSeams, saved); });
  const claimed = 1;
  let answered!: (s: string) => void;
  const answer = new Promise<string>((r) => { answered = r; });
  const path = await unixServer(t, (c, b) => { host.serve(c, b, 1 << 20); c.on("data", () => {}); });
  const client = perlClient(path, enc({ v: 1, id: 1, verb: "status", args: {}, deadline_ms: 3000, pid: claimed, caller: { pid: claimed } }), { waitS: 0.2 });
  const pidP = new Promise<number>((res) => client.stdout.once("data", (d) => res(Number(String(d)))));
  // Args are strict, so the claim rides at the top level, where nothing reads it. The answer is read on the daemon side.
  const r = await new Promise<{ ok: boolean; error?: { code: string } }>((res) => {
    const orig = host.answer.bind(host);
    host.answer = async (line, sock, conn) => { const out = await orig(line, sock, conn); res(JSON.parse(Buffer.from(out.trim(), "base64").toString("utf8"))); answered(out); return out; };
  });
  await answer;
  const pid = await pidP;
  client.kill();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(lsof, 0, "the kernel answered; lsof never ran");
  assert.ok(pid > 0 && read.includes(pid), `read ${read} for ${pid}`);
  assert.ok(!read.includes(claimed));
});

test("T950: the kernel's pid is refused when it is gone or reborn before the birth read; lsof then answers", darwin, async (t) => {
  const { kernelPeer } = await import("../src/mcp-relay.ts");
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-kstale-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  type Res = { ok: boolean; error?: { code: string; outcome: string } };
  const run = async (kernel: (c: Socket) => Promise<{ pid: number; bornUs: number } | null>, lsofPid: number | null, client: (path: string) => void, delayMs = 0) => {
    const calls = { lsof: 0 };
    const host = startRpcHost(node, async () => { calls.lsof++; return lsofPid; }, { inline: true, kernelPeer: kernel });
    const res = new Promise<Res>((resolveRes) => {
      const orig = host.answer.bind(host);
      host.answer = async (line, sock, conn) => { const out = await orig(line, sock, conn); resolveRes(JSON.parse(Buffer.from(out.trim(), "base64").toString("utf8"))); return out; };
    });
    const path = await unixServer(t, (c, b) => setTimeout(() => host.serve(c, b, 1 << 20), delayMs));
    client(path);
    return { r: await res, ...calls };
  };
  const line = enc({ v: 1, id: 1, verb: "status", args: {}, deadline_ms: 3000 });
  const local = (path: string) => { const c = connectTo(path); c.write(line); c.on("data", () => {}); c.on("error", () => {}); setTimeout(() => c.destroy(), 2000); };
  // No kernel answer: lsof names the holder.
  const none = await run(async () => null, process.pid, local);
  assert.deepEqual([none.r.ok, none.lsof], [true, 1]);
  // A kernel answer, but the birth read shows another second (reborn in between): refused, nothing ran.
  const reborn = await run(async () => ({ pid: process.pid, bornUs: 1_000_000 }), process.pid, local);
  assert.deepEqual([reborn.r.ok, reborn.r.error?.code, reborn.r.error?.outcome, reborn.lsof], [false, "E_RPC_PEER", "none", 0]);
  // The real kernel read: the writer forked a child holding the fd and exited, so its pid is gone; lsof answers (here: nobody).
  const gone = await run(kernelPeer, null, (path) => { perlClient(path, line, { fork: true }); }, 300);
  assert.deepEqual([gone.r.ok, gone.r.error?.code, gone.r.error?.outcome, gone.lsof], [false, "E_RPC_PEER", "none", 1]);
});

// Deterministic host behaviour, inline (no worker) with an injected peer lookup, as the AC3 review reproduced it.
test("the deadline bounds the peer lookup, and unknown, duplicate and committed outcomes are told apart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-host-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  node.registerAgent("peer");
  t.after(() => { rpcSeams.afterVerb = null; node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  type Res = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string; outcome: string; fix?: string } };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let lookup: () => Promise<number | null> = async () => process.pid;
  const host = startRpcHost(node, () => lookup(), { inline: true });
  const call = async (verb: string, args: Record<string, unknown>, deadline_ms: number) => {
    const t0 = Date.now(), out = await host.answer(enc({ v: 1, id: 1, verb, args, deadline_ms }), {} as Socket);
    return { ms: Date.now() - t0, r: JSON.parse(Buffer.from(out, "base64").toString("utf8")) as Res };
  };
  const messages = () => (node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n;

  // A lookup slower than the budget answers at the deadline with outcome none (it used to wait the lookup out: 522 ms for 20 ms).
  lookup = () => new Promise((r) => setTimeout(() => r(null), 520));
  const slow = await call("status", {}, 20);
  assert.ok(slow.ms < 270, `answered after ${slow.ms} ms`);
  assert.deepEqual([slow.r.ok, slow.r.error?.code, slow.r.error?.outcome], [false, "E_DEADLINE", "none"]);
  // A lookup that finishes after the deadline never dispatches: the send is not written, even later.
  lookup = () => new Promise((r) => setTimeout(() => r(process.pid), 100));
  const before = messages(), late = await call("send", { as: "solo", to: "peer", subject: "late", body: "x", idempotency_key: "k-late" }, 20);
  assert.deepEqual([late.r.error?.code, late.r.error?.outcome], ["E_DEADLINE", "none"]);
  await sleep(300);
  assert.equal(messages(), before);
  assert.equal(node.store.get("idem:solo:k-late"), undefined);

  lookup = async () => process.pid;
  const send = { as: "solo", to: "peer", subject: "hi", body: "x" };
  // Uncertain write: the send commits, but its answer misses the deadline, so the outcome is unknown, with a replay fix.
  rpcSeams.afterVerb = async (req) => { if (req.verb === "send") await sleep(500); };
  const uncertain = await call("send", { ...send, idempotency_key: "k-u" }, 100);
  assert.deepEqual([uncertain.r.error?.code, uncertain.r.error?.outcome], ["E_DEADLINE", "unknown"]);
  assert.match(uncertain.r.error!.fix!, /idempotency_key/);
  await sleep(600);
  rpcSeams.afterVerb = null;
  const committedId = node.store.get("idem:solo:k-u");
  assert.ok(committedId, "the uncertain send did commit");
  // The retry after unknown returns the original id, as a duplicate; a routine repeat is the same duplicate; a new key is new mail.
  const retry = await call("send", { ...send, idempotency_key: "k-u" }, 3000);
  assert.deepEqual([retry.r.ok, retry.r.data?.id, retry.r.data?.duplicate], [true, committedId, true]);
  const repeat = await call("send", { ...send, idempotency_key: "k-u" }, 3000);
  assert.deepEqual([repeat.r.data?.id, repeat.r.data?.duplicate], [committedId, true]);
  const fresh = await call("send", { ...send, idempotency_key: "k-new" }, 3000);
  assert.equal(fresh.r.ok, true);
  assert.notEqual(fresh.r.data?.id, committedId);
  assert.equal(fresh.r.data?.duplicate, undefined);

  // A failure after the commit: committed (the key shows it) with the id; without a key nothing tells, so unknown.
  rpcSeams.afterVerb = (req) => { if (req.verb === "send") throw new Error("receipt step failed"); };
  const post = await call("send", { ...send, idempotency_key: "k-c" }, 3000);
  assert.deepEqual([post.r.ok, post.r.error?.outcome], [false, "committed"]);
  assert.ok(post.r.error!.message.includes(node.store.get("idem:solo:k-c")!));
  const blind = await call("send", send, 3000);
  assert.deepEqual([blind.r.ok, blind.r.error?.outcome], [false, "unknown"]);
  // A refusal is none whatever happened before it: nothing was written.
  rpcSeams.afterVerb = null;
  const refused = await call("send", { as: "solo", to: "nobody-here", subject: "x", body: "x", idempotency_key: "k-r" }, 3000);
  assert.deepEqual([refused.r.ok, refused.r.error?.outcome], [false, "none"]);
});

// T935: many requests on one connection, the peer lookup once per connection, and a fresh peer read on every request.
test("one connection carries many requests: one peer lookup, answers by id, a reborn peer refused and proven again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-conn-")), node = new MbxNode(join(root, "mail"), { host: "alpha" }), sock = join(root, "s.sock");
  let lookups = 0, reborn = false;
  const host = startRpcHost(node, async () => { lookups++; return process.pid; }, { inline: true });
  const srv = createServer({ allowHalfOpen: true }, (c) => { let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.pause(); host.serve(c, b, 1 << 20); } }); });
  await new Promise<void>((r) => srv.listen(sock, r));
  t.after(() => { rpcSeams.afterVerb = null; srv.close(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // A reborn peer: the same pid at another birth (the fresh read is the only place that can tell).
  injectReads(t, { self: () => reborn ? { ppid: 1, start: "ps-utc:Mon Jan 1 00:00:00 2001" } : undefined });
  type Res = { id: unknown; ok: boolean; error?: { code: string; outcome: string } };
  const open = () => {
    const c = connectTo(sock), got: Res[] = [], waiters: (() => void)[] = []; let buf = "";
    c.on("data", (d) => { buf += d; for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) { got.push(JSON.parse(Buffer.from(buf.slice(0, nl), "base64").toString("utf8"))); buf = buf.slice(nl + 1); waiters.splice(0).forEach((w) => w()); } });
    const until = async (n: number) => { while (got.length < n) await new Promise<void>((r) => waiters.push(r)); return got.slice(0, n); };
    return { send: (id: unknown, verb = "status") => c.write(enc({ v: 1, id, verb, args: {}, deadline_ms: 3000 })), until, end: () => new Promise((r) => { c.on("end", r); c.end(); }) };
  };
  // Answers come as each request finishes, matched by id: the slow one answers last.
  rpcSeams.afterVerb = async (req) => { if (req.id === "slow") await new Promise((r) => setTimeout(r, 200)); };
  const a = open();
  a.send("slow"); a.send(2); a.send(3);
  const order = (await a.until(3)).map((r) => [r.id, r.ok]);
  // 2 and 3 run concurrently, so either may answer first (T960: a macOS runner answered 3 first); the protocol guarantees only
  // that answers are not held in send order behind the slow one.
  assert.deepEqual(order[2], ["slow", true]);
  assert.deepEqual(order.slice(0, 2).sort((x, y) => Number(x[0]) - Number(y[0])), [[2, true], [3, true]]);
  assert.equal(lookups, 1, "the peer lookup runs once per connection");
  // The peer is read fresh on every request: reborn, it is refused with nothing run, and the binding is dropped.
  reborn = true;
  a.send(4);
  const [, , , r4] = await a.until(4);
  assert.deepEqual([r4.id, r4.ok, r4.error?.code, r4.error?.outcome], [4, false, "E_RPC_PEER", "none"]);
  reborn = false;
  a.send(5);
  const r5 = (await a.until(5))[4];
  assert.equal(r5.ok, true);
  assert.equal(lookups, 2, "after a refusal the socket's peer is proven again");
  await a.end(); // the daemon ends the connection once the caller ended and every answer is written
  // A new connection proves its own peer: nothing carries over from a closed one.
  const b = open();
  b.send(1);
  assert.equal((await b.until(1))[0].ok, true);
  assert.equal(lookups, 3);
  await b.end();
});

test("a request's process view never keeps an unknown read and reads every pid at most once while fresh", (t) => {
  let fail = true;
  const stats = injectReads(t, { fail: () => fail });
  const view = new ProcView();
  assert.equal(view.lookup(process.pid), null, "a failed read is unknown");
  fail = false;
  const p = view.lookup(process.pid);
  assert.equal(stats.reads, 2, "the unknown answer was not kept: the next lookup read again");
  assert.ok(p && p !== "gone" && p.ppid === process.ppid && /^(ps-utc|linux):/.test(p.start));
  view.lookup(process.pid);
  assert.equal(stats.reads, 2, "a settled answer serves the same request while fresh");
  const table = view.table();
  assert.equal(table.get(process.pid)?.ppid, process.ppid);
  assert.equal(table.unknown, false);
});

// ---- T935 review: each test below failed before its fix -------------------------------------------------------------------
type Ans = { id: unknown; ok: boolean; data?: Record<string, unknown>; error?: { code: string; outcome: string } };
const birthOf = async (pid: number) => (await (await import("../src/proc.ts")).readProcsFreshAsync([pid], 10_000)).get(pid) as { start: string }; // T1007: no runner stall past 1 s
/** An inline RPC host behind its own socket, with an injected peer lookup, and a client that matches answers by id. */
async function rpcFixture(t: import("node:test").TestContext, lineMax = 1 << 20) {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-rev-")), node = new MbxNode(join(root, "mail"), { host: "alpha" }), sock = join(root, "s.sock");
  node.registerAgent("peer");
  const f = { lookups: 0, lookup: async (): Promise<number | null> => process.pid };
  const host = startRpcHost(node, () => { f.lookups++; return f.lookup(); }, { inline: true });
  // Every client and accepted connection is destroyed in t.after: srv.close() leaves open connections, which kept the file alive.
  const conns = new Set<Socket>();
  const srv = createServer({ allowHalfOpen: true }, (c) => { conns.add(c); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\n")) { c.pause(); host.serve(c, b, lineMax); } }); });
  await new Promise<void>((r) => srv.listen(sock, r));
  t.after(() => { rpcSeams.afterVerb = null; for (const c of conns) c.destroy(); srv.close(); host.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const open = () => {
    const c = connectTo(sock);
    conns.add(c);
    const got = new Map<unknown, Ans>(), waiters: (() => void)[] = []; let buf = "", ended = false;
    c.on("data", (d) => { buf += d; for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) { const r = JSON.parse(Buffer.from(buf.slice(0, nl), "base64").toString("utf8")) as Ans; got.set(r.id, r); buf = buf.slice(nl + 1); waiters.splice(0).forEach((w) => w()); } });
    c.on("end", () => { ended = true; waiters.splice(0).forEach((w) => w()); });
    const wait = async (ok: () => boolean) => { while (!ok() && !ended) await new Promise<void>((r) => waiters.push(r)); };
    return {
      c, got,
      send: (id: unknown, verb = "status", args: Record<string, unknown> = {}, deadline_ms = 3000) => c.write(enc({ v: 1, id, verb, args, deadline_ms })),
      answer: async (id: unknown) => { await wait(() => got.has(id)); return got.get(id)!; },
      count: async (n: number) => { await wait(() => got.size >= n); return got.size; },
      ended: async () => { await wait(() => false); },
    };
  };
  return { node, f, open };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mailFixture(t: import("node:test").TestContext) {
  const { IdentityLeases, inspectLeaseProcess } = await import("../src/identity-leases.ts");
  const { identityGeneration, publishIdentityControl } = await import("../src/identity-control.ts");
  const { node, open } = await rpcFixture(t);
  const client = open(), agent = "reader", cli = "claude", session = "mail-session", keyFp = "aaaa-bbbb-cccc-dddd";
  const pid = process.pid, start = inspectLeaseProcess(pid).start!;
  node.registerAgent(agent);
  const leases = new IdentityLeases(node.store);
  const lease = leases.claim(agent, { pid, start, keyFp, cli, sessionId: session });
  publishIdentityControl(node.store, { v: 1, cli, session_id: session, lease_session_id: session, control_key: keyFp,
    mcp_pid: pid, mcp_start: start, parent_pid: pid, parent_start: start, agent, generation: identityGeneration(lease.token) });
  let seq = 0;
  const rpc = (verb: string, args: Record<string, unknown>, deadline = 3000) => {
    client.send(++seq, verb, { as: agent, cli, session, ...args }, deadline);
    return client.answer(seq);
  };
  return { node, rpc, held: <T>(fn: () => T) => leases.withHeld(agent, lease.token, fn), release: () => leases.release(agent, lease.token) };
}

test("T1158: send refuses an unknown recipient unless new_mailbox is true, then retries leave one first message", async t => {
  const { node, rpc } = await mailFixture(t);
  const mail = { to: "future-worker", subject: "assignment", body: "welcome", idempotency_key: "first" };
  for (const args of [mail, { ...mail, new_mailbox: false }]) {
    const denied = await rpc("send", args);
    assert.deepEqual([denied.error?.code, denied.error?.outcome], ["UNKNOWN_RECIPIENT", "none"]);
  }
  assert.equal((await rpc("send", { ...mail, new_mailbox: "true" })).error?.code, "E_RPC_ARGS");
  assert.equal(node.inbox(mail.to).length, 0);
  const first = await rpc("send", { ...mail, new_mailbox: true });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const again = await rpc("send", { ...mail, new_mailbox: true });
  assert.deepEqual([again.data?.duplicate, again.data?.id], [true, first.data?.id]);
  assert.deepEqual(node.inbox(mail.to).map(m => m.id), [first.data?.id]);
});

test("T1162: send records what a new mailbox is with its first message; a refused kind sends nothing", async t => {
  const { node, rpc } = await mailFixture(t);
  const mail = { to: "t77-worker", subject: "assignment", body: "welcome" };
  const nothing = () => assert.deepEqual([node.inbox("t77-worker").length, node.mailboxKind("t77-worker")], [0, { lifetime: null, role: null, task: null }]);
  // The three fields need new_mailbox, exactly one recipient by name, and the agreed forms.
  for (const args of [{ ...mail, mailbox_task: "T77" }, { ...mail, to: ["t77-worker", "t78-worker"], new_mailbox: true, mailbox_task: "T77" },
    { ...mail, new_mailbox: true, mailbox_task: "77" }, { ...mail, new_mailbox: true, mailbox_lifetime: "forever" }, { ...mail, new_mailbox: true, mailbox_role: "r".repeat(65) }]) {
    const refused = await rpc("send", args);
    assert.deepEqual([refused.error?.code, refused.error?.outcome], ["USAGE_ERROR", "none"], JSON.stringify(args));
  }
  assert.equal((await rpc("send", { ...mail, new_mailbox: true, mailbox_task: 77 })).error?.code, "E_RPC_ARGS");
  // The sender leads no project: it may prepare a worker's mailbox as ephemeral, never a persistent one.
  const denied = await rpc("send", { ...mail, new_mailbox: true, mailbox_lifetime: "persistent" });
  assert.deepEqual([denied.error?.code, denied.error?.outcome], ["MAILBOX_KIND_DENIED", "none"]);
  nothing();
  const made = await rpc("send", { ...mail, new_mailbox: true, mailbox_role: "worker", mailbox_task: "T77", idempotency_key: "first" });
  assert.equal(made.ok, true, JSON.stringify(made.error));
  assert.deepEqual(node.mailboxKind("t77-worker"), { lifetime: "ephemeral", role: "worker", task: "T77" });
  // A retry is the same message, and the mailbox it made is no longer new: nothing changes.
  const again = await rpc("send", { ...mail, new_mailbox: true, mailbox_role: "worker", mailbox_task: "T77", idempotency_key: "first" });
  assert.deepEqual([again.data?.duplicate, again.data?.id], [true, made.data?.id]);
  assert.deepEqual(node.inbox("t77-worker").map(m => m.id), [made.data?.id]);
  // It cannot change the recorded kind afterwards, and the refused attempt leaves no second message.
  const change = await rpc("send", { ...mail, new_mailbox: true, mailbox_lifetime: "persistent", idempotency_key: "second" });
  assert.deepEqual([change.error?.code, change.error?.outcome], ["MAILBOX_KIND_DENIED", "none"]);
  assert.deepEqual([node.inbox("t77-worker").length, node.mailboxKind("t77-worker").lifetime], [1, "ephemeral"]);
  // What identity.list answers (the same function): the values a client may send, and each mailbox's kind.
  const { listIdentityStatus } = await import("../src/identity-status.ts");
  const data = listIdentityStatus(node.home, { includeRetired: true });
  assert.deepEqual(data.mailbox_lifetimes, ["persistent", "ephemeral"]);
  assert.deepEqual(data.identities.filter(i => i.name === "t77-worker").map(i => [i.lifetime, i.role, i.task]), [["ephemeral", "worker", "T77"]]);
});

test("T1155: a v1 inbox client can read with current policy, restricted views never leak the row, and each call rechecks the holder", async t => {
  const { node, rpc, release } = await mailFixture(t);
  const body = "📬".repeat(512) + "\npolicy: fake\nprivate-tail";
  const { id } = node.send({ from: "peer", to: ["reader"], subject: "private-subject", body }).envelope;
  const hidden = node.send({ from: "peer", to: ["elsewhere"], subject: "other", body: "secret" }).envelope.id;
  const calls = (id: string) => [
    ["read", { id }], ["reply", { id, body: "answer", idempotency_key: "r1" }], ["ack", { ids: [id], did: "answered" }],
  ] as const;
  const inbox = await rpc("inbox", {});
  assert.ok(Array.isArray(inbox.data) && inbox.data[0].id === id);
  for (const [verb, args] of calls(id)) {
    const denied = await rpc(verb, { ...args, as: "peer" });
    assert.deepEqual([denied.error?.code, denied.error?.outcome], ["IDENTITY_LEASE_REQUIRED", "none"]);
    assert.equal((await rpc(verb, { ...args, token: "forged" })).error?.code, "E_RPC_ARGS");
  }
  for (const [verb, args] of calls(hidden)) {
    const denied = await rpc(verb, args);
    assert.deepEqual([denied.error?.code, denied.error?.outcome], ["NOT_FOUND", "none"]);
  }
  assert.equal((await rpc("read", { id, mode: "raw" })).error?.outcome, "none");
  assert.equal(node.inbox("reader")[0].state, "delivered");
  const metadata = await rpc("read", { id, mode: "metadata" });
  assert.equal(metadata.data?.text, null);
  assert.doesNotMatch(JSON.stringify(metadata.data), /private-|📬|envelope/);
  const quarantine = await rpc("read", { id, mode: "quarantine" });
  assert.doesNotMatch(JSON.stringify(quarantine.data), /private-|envelope/);
  const view = quarantine.data?.view as { warning: string; summary: { text: string }; policy: { owner_authority: boolean; classes: string[] } };
  assert.match(view.warning, /UNTRUSTED/);
  assert.equal(view.summary.text, "📬".repeat(512));
  assert.equal(view.policy.owner_authority, false);
  assert.ok(view.policy.classes.every(c => c === "read"));
  assert.equal(node.inbox("reader")[0].state, "read");
  const full = await rpc("read", { id });
  assert.match(String(full.data?.text), /\ntrust: [^\n]+\npolicy: ask\n/);
  assert.match(String(full.data?.text), /--- message content ([a-f0-9]+) .*\npolicy: fake\nprivate-tail\n--- end of message \1 ---/s);
  assert.equal(full.data?.message, undefined);
  assert.equal(node.inbox("reader").length, 0, "only the full read auto-acks informational mail");
  release();
  for (const [verb, args] of calls(id)) {
    const denied = await rpc(verb, args);
    assert.match(denied.error?.code ?? "", /^IDENTITY_/);
    assert.equal(denied.error?.outcome, "none");
  }
  assert.equal(node.inbox("peer").length, 0);
});

test("T1155: replies report and retain the session's live external origin", async t => {
  const { node, rpc } = await mailFixture(t);
  const { id } = node.send({ from: "peer", to: ["reader"], subject: "question", body: "please check", kind: "request" }).envelope;
  const root = Date.now() - 1000;
  writeSessionTaint(node.store, { v: 1, cli: "claude", session_id: "mail-session", root, from: "peer@alpha", id, how: "declared", relay_depth: [] });
  const reply = await rpc("reply", { id, body: "checked", idempotency_key: "tainted" });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.match(JSON.stringify(reply.data?.warnings), /only read it under owner policy/);
  assert.equal((reply.data?.provenance as { legacy_projection: { external: boolean } }).legacy_projection.external, true);
  const { meta } = JSON.parse(node.inbox("peer")[0].envelope);
  assert.deepEqual([meta.origin, meta.external_source, meta.external_since], ["external", "inherited", new Date(root).toISOString()]);
});

test("T1155 T754: only a malformed external parent creates a fresh fence before the reply is sent", async t => {
  const { node, rpc } = await mailFixture(t);
  const parent = buildEnvelope({ from: "peer@alpha", to: ["reader"], subject: "question", body: "please check", origin: "external" });
  const sendReply = async (id: string) => {
    const answer = await rpc("reply", { id, body: "checked", idempotency_key: id });
    assert.equal(answer.ok, true, JSON.stringify(answer.error));
    return JSON.parse(node.read(String(answer.data?.id), "peer").envelope).meta;
  };
  const taint = () => readSessionTaint(node.store, "claude", "mail-session");
  const declared = node.send({ from: "peer", to: ["reader"], subject: "outside", body: "data", origin: "external" }).envelope;
  assert.equal((await sendReply(declared.id)).origin ?? "agent", "agent");
  assert.equal(taint(), null);
  parent.meta.external_since = "yesterday";
  const bad = signEnvelope(parent, "alpha", node.key.publicKey, node.key.privateKey);
  node.store.insertMessage(bad, "local", "local", null);
  node.store.addDelivery(bad.id, "reader");
  const meta = await sendReply(bad.id);
  assert.deepEqual([taint()?.how, taint()?.id], ["malformed", bad.id]);
  assert.deepEqual([meta.origin, meta.external_since], ["external", new Date(taint()!.root).toISOString()]);
});

test("T1155: a reply key binds the operation and normalized request, even when send names the same parent", async t => {
  const { node, rpc } = await mailFixture(t);
  node.registerAgent("other");
  const { id } = node.send({ from: "peer", to: ["reader"], subject: "question", body: "please check" }).envelope;
  const reply = { id, body: "checked", idempotency_key: "reply" };
  const first = await rpc("reply", reply);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const repeat = await rpc("reply", { ...reply, kind: "reply", urgent: false, needs_reply: false });
  assert.deepEqual([repeat.data?.id, repeat.data?.duplicate], [first.data?.id, true]);
  const send = { to: "other", reply_to: id, body: "checked", idempotency_key: "send" };
  assert.equal((await rpc("send", send)).ok, true);
  for (const change of [{ body: "changed" }, { kind: "request" }, { urgent: true }, { needs_reply: true }, { idempotency_key: "send" }]) {
    const result = await rpc("reply", { ...reply, ...change });
    assert.deepEqual([result.error?.code, result.error?.outcome], ["USAGE_ERROR", "none"]);
  }
  assert.equal((await rpc("send", { ...send, idempotency_key: "reply" })).error?.outcome, "none");
  assert.deepEqual([node.inbox("peer").length, node.inbox("other").length], [1, 1]);
});

async function designateReader(node: MbxNode) {
  const { createOwnerKey, unlockOwnerKey } = await import("../src/owner.ts");
  const { makeLead, storeLead } = await import("../src/lead-record.ts");
  const { canonical, signData } = await import("../src/crypto.ts");
  const { slotFor } = await import("../src/project-slot.ts");
  const project = join(realpathSync(node.home), "office");
  mkdirSync(project);
  createOwnerKey(node.home, "test-only-passphrase");
  const owner = unlockOwnerKey(node.home, "test-only-passphrase");
  const lead = makeLead({ project, agent: "reader", host: node.host, ownerPub: owner.publicKey });
  storeLead(node, lead, signData(owner.privateKey, canonical(lead)));
  return { project, slotFor };
}

test("T1160: a project lead starts a new chain in its session's project without clearing external origin", async t => {
  const { node, rpc } = await mailFixture(t);
  const { project } = await designateReader(node);
  node.bindSession({ agent: "reader", cli: "claude", session_id: "mail-session", cwd: project, pid: process.pid });
  const { id } = node.send({ from: "scout", to: ["reader"], subject: "chain", body: "look", hop: 5 }).envelope;
  writeSessionTaint(node.store, { v: 1, cli: "claude", session_id: "mail-session", root: Date.now(), from: "scout@alpha", id, how: "malformed", relay_depth: [] });
  assert.equal((await rpc("read", { id })).ok, true);
  assert.equal((await rpc("send", { to: "peer", subject: "next", body: "ok" })).ok, true);
  const { meta } = JSON.parse(node.inbox("peer")[0].envelope);
  assert.deepEqual([meta.hop ?? 0, meta.origin], [0, "external"]);
});

test("T1160: failure to load relay history rolls back a read without replacing a higher hop", async t => {
  const { node, rpc } = await mailFixture(t);
  const key = "relay-depth:claude:mail-session", get = node.store.get.bind(node.store);
  const high = JSON.stringify([{ from: "prior@alpha", hop: 17, at: Date.now() }]);
  node.store.set(key, high);
  const { id } = node.send({ from: "peer", to: ["reader"], subject: "low", body: "next", hop: 1 }).envelope;
  let fail = true;
  t.mock.method(node.store, "get", (k: string) => {
    if (k === key && fail) { fail = false; throw new Error("history unavailable"); }
    return get(k);
  });
  assert.equal((await rpc("read", { id })).ok, false);
  assert.equal(fail, false);
  assert.equal(get(key), high);
  assert.equal(node.inbox("reader")[0].state, "delivered");
  assert.equal((await rpc("read", { id })).ok, true);
  assert.deepEqual(JSON.parse(get(key)!).map((h: SessionTaintHop) => h.hop), [17, 1]);
});

test("T1160: relay history expires in an hour, isolates sessions, caps the lowest depths first and ignores corruption", async t => {
  const { node, rpc } = await mailFixture(t);
  const now = Date.now(), cli = "claude", sid = "mail-session";
  const reads = Array.from({ length: 502 }, (_, i) => ({ from: `sender${i}@alpha`, hop: i ? 1 : 999, at: now }));
  const memory = new Map<string, SessionTaintHop>();
  relayHistory(node.store, cli, sid, now, 0, memory, reads);
  assert.equal(memory.size, 502);
  const saved = relayHistory(node.store, cli, sid, now, 0);
  assert.equal(saved.length, 500);
  assert.equal(saved[0].hop, 999);
  assert.deepEqual(relayHistory(node.store, cli, "other", now, 0), []);
  assert.deepEqual(relayHistory(node.store, cli, sid, now + 3_600_000, 0), []);
  assert.equal(readSessionTaint(node.store, cli, sid), null);
  const send = () => rpc("send", { to: "peer", subject: "next", body: "ok" });
  assert.equal((await send()).ok, true);
  assert.equal(JSON.parse(node.inbox("peer")[0].envelope).meta.hop, 1000);
  node.store.set("relay-depth:claude:mail-session", "{bad");
  assert.equal((await send()).ok, true);
  const get = node.store.get.bind(node.store);
  t.mock.method(node.store, "get", (key: string) => {
    if (key.startsWith("relay-depth:")) throw new Error("history unavailable");
    return get(key);
  });
  assert.equal((await send()).ok, true);
});

test("T1155: a lost office ack stays on that copy and distinct actions with the same preview are audited", async t => {
  const { node, rpc, held } = await mailFixture(t);
  const { project, slotFor } = await designateReader(node);
  // CLI, MCP and core have no personal selector. Their next ack must still prefer a newly arrived personal copy.
  const legacy = node.send({ from: "peer", to: ["office"], subject: "legacy", body: "please check" }).envelope.id;
  held(() => node.ack(legacy, "reader"));
  node.store.addDelivery(legacy, "reader");
  held(() => node.ack(legacy, "reader"));
  assert.deepEqual(held(() => node.ackCopies(legacy, "reader")).map(c => c.state), ["acked", "acked"]);
  const { id } = node.send({ from: "peer", to: ["office"], subject: "office", body: "please check", kind: "request" }).envelope;
  const prefix = "a".repeat(200), ack = { id, did: prefix + "1" };
  const delayed = Promise.withResolvers<void>();
  rpcSeams.afterVerb = () => delayed.promise;
  const late = await rpc("ack", ack, 1000);
  delayed.resolve();
  rpcSeams.afterVerb = null;
  assert.equal(late.error?.outcome, "unknown");
  assert.equal(node.store.db.prepare("SELECT state FROM deliveries WHERE agent=? AND msg_id=?").get(slotFor(project), id)?.state, "acked");
  node.store.addDelivery(id, "reader");
  assert.deepEqual((await rpc("ack", ack)).data?.acked, [id]);
  assert.equal((await rpc("ack", { id, did: prefix + "2" })).ok, true);
  assert.equal(node.inbox("reader")[0].id, id);
  const actions = node.store.db.prepare("SELECT detail FROM audit WHERE event='peer_action'").all().map(r => JSON.parse(String(r.detail)));
  assert.deepEqual(actions.map(a => [a.recipient, a.did]), [[slotFor(project), prefix], [slotFor(project), prefix]]);
  assert.notEqual(actions[0].did_hash, actions[1].did_hash);
  assert.equal((await rpc("ack", { id, personal: true })).ok, true);
  assert.equal(node.inbox("reader").length, 0);
});

test("T1155: lost reply and ack answers are unknown and retry once, including the action audit", async t => {
  const { node, rpc } = await mailFixture(t);
  const { id, thread } = node.send({ from: "peer", to: ["reader"], subject: "question", body: "please check", kind: "request" }).envelope;
  const reply = { id, body: "checked", idempotency_key: "answer" }, ack = { ids: [id], did: "Checked the result", note: "done" };
  assert.equal((await rpc("reply", { id, body: "no key" })).error?.outcome, "none");
  assert.equal((await rpc("ack", { ...ack, ids: [id, "missing"] })).error?.outcome, "none");
  assert.equal(node.inbox("reader")[0].state, "delivered", "failed batch rolled back");
  for (const [verb, args] of [["reply", reply], ["ack", ack]] as const) {
    const delayed = Promise.withResolvers<void>();
    rpcSeams.afterVerb = () => delayed.promise;
    const late = await rpc(verb, args, 1000);
    delayed.resolve();
    rpcSeams.afterVerb = null;
    assert.deepEqual([late.error?.code, late.error?.outcome], ["E_DEADLINE", "unknown"]);
    const retry = await rpc(verb, args);
    assert.equal(retry.ok, true, JSON.stringify(retry.error));
    if (verb === "reply") {
      const [answer] = node.inbox("peer");
      assert.deepEqual([retry.data?.duplicate, retry.data?.id, retry.data?.thread, retry.data?.reply_to], [true, answer.id, thread, id]);
      assert.deepEqual([answer.kind, answer.subject, answer.body], ["reply", "Re: question", "checked"]);
      assert.equal(JSON.parse(answer.envelope).meta.sender_verification, "leased");
      assert.equal(JSON.parse(answer.envelope).meta.origin, undefined);
    } else assert.deepEqual(retry.data?.acked, [id]);
  }
  assert.equal(node.inbox("peer").length, 1);
  assert.equal(node.inbox("reader").length, 0);
  assert.equal(node.store.db.prepare("SELECT 1 FROM audit WHERE event='peer_action'").all().length, 1);
  const other = node.send({ from: "peer", to: ["reader"], subject: "other", body: "another" }).envelope.id;
  assert.equal((await rpc("reply", { ...reply, id: other })).error?.outcome, "none", "key cannot attest a different parent");
  await rpc("read", { id: other });
  rpcSeams.afterVerb = () => { throw Object.assign(new Error("lost answer"), { code: "STORE_BUSY" }); };
  assert.equal((await rpc("ack", { id: other, did: ack.did })).error?.outcome, "committed");
  assert.equal(node.store.db.prepare("SELECT 1 FROM audit WHERE event='peer_action'").all().length, 2, "auto-ack still allows a later action");
});

test("review 1: the peer pid binds with its birth when lsof answers, even when the request that asked has timed out", async (t) => {
  const { f, open } = await rpcFixture(t);
  let birth: string | null = null; // null: the real read
  injectReads(t, { self: () => birth === null ? undefined : { ppid: process.ppid, start: birth } });
  f.lookup = () => new Promise((r) => setTimeout(() => r(process.pid), 60));
  const a = open();
  a.send(1, "status", {}, 20);
  assert.equal((await a.answer(1)).error?.code, "E_DEADLINE");
  await sleep(150); // the lookup finished after the deadline and bound pid + birth
  birth = "ps-utc:Sun Dec 20 07:00:00 2026"; // the pid now names another process (the fd was passed on, the pid reused)
  a.send(2);
  const r = await a.answer(2);
  assert.deepEqual([r.ok, r.error?.code, r.error?.outcome], [false, "E_RPC_PEER", "none"], "the reused pid never runs as the bound peer");
  // A birth after the lookup began is a reused pid: nothing binds, and the next request proves again.
  birth = "ps-utc:Mon Jan 1 00:00:00 2099";
  f.lookup = async () => process.pid;
  const b = open(), before = f.lookups;
  b.send(1);
  assert.deepEqual([(await b.answer(1)).error?.code], ["E_RPC_PEER"]);
  birth = null;
  b.send(2);
  assert.equal((await b.answer(2)).ok, true);
  assert.equal(f.lookups, before + 2, "a refused birth left nothing bound");
});

test("review 2: a proven connection whose peer exited is refused on its next request, even after the pid is reused", async (t) => {
  const { node, f, open } = await rpcFixture(t);
  // The injected process view: what a fresh read of the bound pid shows now (undefined: the real process).
  let now: FreshRead | undefined;
  injectReads(t, { self: () => now });
  const a = open(), send = { as: "solo", to: "peer", subject: "s", body: "x" };
  a.send(1, "send", { ...send, idempotency_key: "r2-a" });
  assert.equal((await a.answer(1)).ok, true);
  // The proven process exits (fd passed on first); its pid is reused by another process, born later.
  now = { ppid: 1, start: "ps-utc:Mon Dec 21 09:00:00 2026" };
  f.lookup = async () => null; // lsof no longer finds the proven process
  a.send(2, "send", { ...send, idempotency_key: "r2-b" });
  const r = await a.answer(2);
  assert.deepEqual([r.ok, r.error?.code, r.error?.outcome], [false, "E_RPC_PEER", "none"]);
  // A zombie (exited, not yet reaped) is refused the same way, and nothing was ever sent as the new process.
  now = "gone";
  a.send(3, "status");
  assert.deepEqual([(await a.answer(3)).error?.code], ["E_RPC_PEER"]);
  assert.equal(node.store.get("idem:solo:r2-b"), undefined);
});

test("T964: on macOS the kernel reader answers each request's peer read at query time: a reborn birth is refused on the very next request", darwin, async (t) => {
  const { node, open } = await rpcFixture(t);
  // The real reader, but once the flag file exists it reports every birth one second later: the pid now names another process.
  const flag = join(mkdtempSync(join(tmpdir(), "mbx-t964-")), "reborn"), saved = kernelReaderSeams.script;
  assert.ok(saved.includes('"p:$pp:$s"'));
  kernelReaderSeams.script = saved.replace('"p:$pp:$s"', `"p:$pp:" . ($s + (-e "${flag}" ? 1 : 0))`);
  _stopKernelReader();
  t.after(() => { kernelReaderSeams.script = saved; _stopKernelReader(); rmSync(dirname(flag), { recursive: true, force: true }); });
  const a = open(), send = { as: "solo", to: "peer", subject: "s", body: "x" }, answered = kernelReaderStats.answered;
  a.send(1, "send", { ...send, idempotency_key: "t964-a" });
  assert.equal((await a.answer(1)).ok, true);
  assert.ok(kernelReaderStats.answered >= answered + 2, "the proof and the request's peer re-read came from the kernel reader");
  writeFileSync(flag, "");
  a.send(2, "send", { ...send, idempotency_key: "t964-b" });
  const r = await a.answer(2);
  assert.deepEqual([r.ok, r.error?.code, r.error?.outcome], [false, "E_RPC_PEER", "none"]);
  assert.equal(node.store.get("idem:solo:t964-b"), undefined, "nothing was sent as the reborn process");
});

test("review 3: a request whose deadline passed during its process read is never dispatched", async (t) => {
  const { node, open } = await rpcFixture(t);
  let delay = 0;
  injectReads(t, { delayMs: () => delay });
  const a = open();
  a.send(1);
  assert.equal((await a.answer(1)).ok, true); // binds the peer
  delay = 300;
  a.send(2, "send", { as: "solo", to: "peer", subject: "s", body: "x", idempotency_key: "r3" }, 200);
  assert.equal((await a.answer(2)).error?.code, "E_DEADLINE");
  await sleep(400);
  assert.equal(node.store.get("idem:solo:r3"), undefined, "nothing was committed after the deadline");
});

test("review 4: one connection runs at most 16 requests at once and answers them all", async (t) => {
  const { open } = await rpcFixture(t);
  let now = 0, max = 0;
  rpcSeams.afterVerb = async () => { max = Math.max(max, ++now); await sleep(30); now--; };
  const a = open();
  for (let i = 0; i < 40; i++) a.send(i, "agents");
  assert.equal(await a.count(40), 40);
  assert.ok(max <= 16, `${max} requests ran at once`);
});

test("review 5: a too-large line still lets the answers already running arrive", async (t) => {
  const { open } = await rpcFixture(t, 4096);
  rpcSeams.afterVerb = async (req) => { if (req.id === "slow") await sleep(200); };
  const a = open();
  a.send("slow", "agents");
  a.c.write("MBXRPC1 " + "A".repeat(8192));
  await a.ended();
  assert.equal(a.got.get("slow")?.ok, true, "the running answer was written");
  assert.equal(a.got.get(null)?.error?.code, "E_RPC_TOO_LARGE");
});

test("review 6 and unknown-retry: a re-check reads its own fresh evidence; unknown stays unknown and a failed read is never reused", async (t) => {
  const { inspectIdentityControlCaller } = await import("../src/identity-control.ts");
  const { retryUnknown } = await import("../src/identity-leases.ts");
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-view-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const start = (await birthOf(process.pid)).start;
  const d = { v: 1 as const, cli: "claude", session_id: "s", lease_session_id: "s", control_key: "k", mcp_pid: process.pid, mcp_start: start,
    parent_pid: process.pid, parent_start: start, agent: "a", generation: null };
  let failing = 0;
  const stats = injectReads(t, { fail: () => failing > 0 && failing-- > 0 });
  const view = new ProcView();
  withProcView(view, () => {
    assert.equal(inspectIdentityControlCaller(d, process.pid, start, true).state, "valid");
    const selected = stats.reads;
    assert.equal(inspectIdentityControlCaller(d, process.pid, start, true).state, "valid");
    assert.equal(stats.reads, selected, "a selecting proof may reuse the request's read");
    assert.equal(inspectIdentityControlCaller(d, process.pid, start).state, "valid");
    assert.ok(stats.reads > selected, "the re-check read again");
    // A failed read is unknown (never invalid), is not kept, and every retry reads again until one answers.
    failing = 2;
    const before = stats.reads, seen: string[] = [];
    const proof = retryUnknown(node.store, () => { const p = inspectIdentityControlCaller(d, process.pid, start); seen.push(p.state); return p; }, (p) => p.state === "unknown");
    assert.deepEqual(seen, ["unknown", "unknown", "valid"]);
    assert.equal(proof.state, "valid");
    assert.equal(stats.reads - before, 3, "each attempt read: no failed read was reused");
  });
});

test("T1106: a read slower than the view's age limit answers the walk that waited for it, once", (t) => {
  const me: FreshRead = { ppid: 4_000_002, start: "ps-utc:Mon Jan 1 00:00:00 2001" }, saved = { ...procReadSeams };
  t.after(() => { Object.assign(procReadSeams, saved); });
  const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
  let reads = 0, slow = ProcView.VIEW_MAX_AGE_MS + 50;
  procReadSeams.readSync = (pids) => { reads++; pause(slow); return new Map(pids.map((p): [number, FreshRead] => [p, me])); };
  const view = new ProcView();
  view.lookupMany([4_000_001, 4_000_002]);
  view.lookup(4_000_001); view.lookup(4_000_002);
  assert.equal(reads, 1, "the slow read is fresh when it arrives, so nothing reads again");
  slow = 0;
  pause(ProcView.VIEW_MAX_AGE_MS + 50);
  view.lookup(4_000_001);
  assert.equal(reads, 2, "past the limit after it arrived, it reads again");
  const restore = view.since();
  view.lookup(4_000_001);
  assert.equal(reads, 3, "a re-check never takes a read that began before it");
  restore();
});

test("T958: a re-check reads the parents its selection walked in the same fresh read, not one read per parent", async (t) => {
  const { execFileSync, spawn } = await import("node:child_process");
  const { inspectIdentityControlCaller } = await import("../src/identity-control.ts");
  // requester (sleep) -> its shell -> this process, the session's provider parent: the walk has one parent in between.
  const sh = spawn("/bin/sh", ["-c", "/bin/sleep 30; true"], { stdio: "ignore" });
  t.after(() => { sh.kill("SIGKILL"); });
  const { readProcsFreshAsync } = await import("../src/proc.ts");
  let leaf = 0;
  for (let i = 0; i < 100 && !leaf; i++) {
    await sleep(20);
    try { leaf = Number(execFileSync("/usr/bin/pgrep", ["-P", String(sh.pid)], { encoding: "utf8" }).trim().split("\n")[0]) || 0; } catch { /* not yet */ }
  }
  assert.ok(leaf, "the shell's child started");
  const start = (await birthOf(process.pid)).start, leafStart = ((await readProcsFreshAsync([leaf], 10_000)).get(leaf) as { start: string }).start;
  const d = { v: 1 as const, cli: "claude", session_id: "s", lease_session_id: "s", control_key: "k", mcp_pid: process.pid, mcp_start: start,
    parent_pid: process.pid, parent_start: start, agent: "a", generation: null };
  const stats = injectReads(t, {});
  const view = new ProcView();
  withProcView(view, () => {
    assert.equal(inspectIdentityControlCaller(d, leaf, leafStart, true).state, "valid", "the selecting proof walked leaf -> shell -> this process");
    const before = stats.reads;
    assert.equal(inspectIdentityControlCaller(d, leaf, leafStart).state, "valid");
    assert.equal(stats.reads - before, 1, "one fresh read answered the re-check and its whole walk");
  });
  assert.deepEqual(view.readChain(leaf, process.pid, 5), [sh.pid]);
  assert.deepEqual(view.readChain(process.pid, process.pid, 5), [], "a caller that is the session's parent walks no parent");
});

test("review 7: a persistent MBXRPC1 connection outlives the control socket's 10 s idle limit", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-idle-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  const relay = startMcpRelay(node);
  t.after(() => { relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await sleep(100);
  const c = connectTo(join(root, "mail", "mcp.sock")); let out = "", closed = false;
  c.on("data", (d) => { out += d; }); c.on("close", () => { closed = true; });
  c.write(enc({ v: 1, id: 1, verb: "version" }));
  await sleep(10_500);
  assert.equal(closed, false, "the idle connection is still open");
  c.write(enc({ v: 1, id: 2, verb: "version" }));
  await sleep(200);
  assert.equal(out.trim().split("\n").length, 2);
  c.destroy();
});

// T1038: Linux's kernel peer evidence, parsed from fixtures (any platform).
test("T1038: unixDiagPeer reads the peer inode of a sock_diag reply for our inode only; anything else is null", async () => {
  const { unixDiagPeer } = await import("../src/mcp-relay.ts");
  const le = (await import("node:os")).endianness() === "LE";
  const reply = (o: { type?: number; family?: number; ino?: number; attrs?: [number, number][] }) => {
    const attrs = o.attrs ?? [[2, 4242]];
    const b = Buffer.alloc(32 + attrs.length * 8);
    const w16 = (v: number, at: number) => le ? b.writeUInt16LE(v, at) : b.writeUInt16BE(v, at), w32 = (v: number, at: number) => le ? b.writeUInt32LE(v, at) : b.writeUInt32BE(v, at);
    w32(b.length, 0); w16(o.type ?? 20, 4);
    b[16] = o.family ?? 1; w32(o.ino ?? 77, 20);
    attrs.forEach(([type, v], i) => { w16(8, 32 + i * 8); w16(type, 34 + i * 8); w32(v, 36 + i * 8); });
    return b;
  };
  assert.equal(unixDiagPeer(reply({}), 77), 4242);
  assert.equal(unixDiagPeer(reply({ attrs: [[0, 1], [2, 4242]] }), 77), 4242, "the peer after another attribute");
  assert.equal(unixDiagPeer(reply({}), 78), null, "a reply about another socket");
  assert.equal(unixDiagPeer(reply({ type: 2 }), 77), null, "NLMSG_ERROR");
  assert.equal(unixDiagPeer(reply({ family: 2 }), 77), null, "not AF_UNIX");
  assert.equal(unixDiagPeer(reply({ attrs: [[1, 9]] }), 77), null, "no peer attribute: unconnected");
  assert.equal(unixDiagPeer(reply({ attrs: [[2, 0]] }), 77), null);
  assert.equal(unixDiagPeer(reply({}).subarray(0, 20), 77), null, "short");
  const bad = reply({}); bad.writeUInt16LE(2, 32); bad.writeUInt16BE(2, 32);
  assert.equal(unixDiagPeer(bad, 77), null, "a malformed attribute length");
});

test("T1038: procHoldsSocket names a pid only when its fd table holds the peer inode, within the cap; else false", async (t) => {
  const { procHoldsSocket } = await import("../src/mcp-relay.ts");
  const { symlinkSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "mbx-proc-fd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fds = (pid: number, links: string[]) => { mkdirSync(join(root, String(pid), "fd"), { recursive: true }); links.forEach((l, i) => symlinkSync(l, join(root, String(pid), "fd", String(i)))); };
  fds(10, ["/dev/null", "pipe:[5]", "socket:[4242]"]);
  fds(11, ["socket:[4243]", "socket:[42420]", "anon_inode:[eventfd]"]);
  fds(12, Array.from({ length: 5 }, (_, i) => i === 4 ? "socket:[4242]" : `socket:[${i}]`));
  assert.equal(await procHoldsSocket(10, 4242, 4096, root), true);
  assert.equal(await procHoldsSocket(11, 4242, 4096, root), false, "no holder: refused (no prefix match)");
  assert.equal(await procHoldsSocket(13, 4242, 4096, root), false, "an unreadable or gone pid: refused");
  assert.equal(await procHoldsSocket(12, 4242, 5, root), true);
  assert.equal(await procHoldsSocket(12, 4242, 4, root), false, "past the cap: refused, never a guess");
});

test("T1038: on Linux the kernel names the connecting pid with no lsof; a forked child that holds the fd after the connector closed it is refused", { skip: process.platform !== "linux" }, async (t) => {
  const { kernelPeer, peerPid, peerSeams } = await import("../src/mcp-relay.ts");
  const saved = peerSeams.lsof;
  peerSeams.lsof = "/nonexistent/lsof";
  t.after(() => { peerSeams.lsof = saved; });
  const one = async (body: string) => {
    let seen!: (k: { k: Awaited<ReturnType<typeof kernelPeer>>; p: number | null }) => void;
    const got = new Promise<{ k: Awaited<ReturnType<typeof kernelPeer>>; p: number | null }>((r) => { seen = r; });
    const path = await unixServer(t, (c) => setTimeout(async () => { const k = await kernelPeer(c); seen({ k, p: await peerPid(c) }); c.destroy(); }, 300));
    const p = spawn("/usr/bin/perl", ["-MIO::Socket::UNIX", "-e", `$| = 1; my $s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die; $s->autoflush(1); ${body}`, path], { stdio: ["ignore", "pipe", "ignore"] });
    let out = ""; p.stdout.on("data", (d) => { out += d; });
    const r = await got;
    p.kill();
    return { ...r, pids: out.trim().split(/\s+/).map(Number) };
  };
  const direct = await one(`print "$$\n"; print $s "x\n"; sleep 3;`);
  assert.equal(direct.k?.pid, direct.pids[0]);
  assert.equal(direct.p, direct.pids[0], "peerPid asks the kernel too");
  assert.ok(direct.k!.bornUs <= Date.now() * 1000 && direct.k!.bornUs > (Date.now() - 60_000) * 1000);
  // SO_PEERCRED names the connector, which closed its copy; only its child holds the peer end. Refused.
  const stale = await one(`print $s "x\n"; my $k = fork(); if (!$k) { sleep 3; exit 0 } close($s); print "$$ $k\n"; sleep 3;`);
  assert.equal(stale.pids.length, 2);
  assert.equal(stale.k, null);
  assert.equal(stale.p, null);
});

// T1065: session.join confirms the proven caller's harness session's mailbox and records its CLEO session id; it never claims.
// The fixture's peer is this test process, which is also the provider process each control endpoint below names.
test("T1065: session.join answers the bound mailbox idempotently, follows a resumed id with no second lease, and refuses an unproven caller", async (t) => {
  const { inspectLeaseProcess, IdentityLeases } = await import("../src/identity-leases.ts");
  const { publishIdentityControl } = await import("../src/identity-control.ts");
  const { recordSessionHint } = await import("../src/registry.ts");
  const { cleoSessionOf } = await import("../src/status-identity.ts");
  const { node, open } = await rpcFixture(t);
  const a = open();
  let seq = 0;
  const rpc = async (verb: string, args: Record<string, unknown>) => { const id = ++seq; a.send(id, verb, args); return a.answer(id); };
  const start = inspectLeaseProcess(process.pid).start!;
  const project = mkdtempSync(join(tmpdir(), "mbx-join-proj-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const leases = new IdentityLeases(node.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  const control = (sid: string, agent: string, provider = process.pid, providerStart = start) => publishIdentityControl(node.store, { v: 1, cli: "claude", session_id: sid,
    lease_session_id: sid, control_key: `k-${sid}`, mcp_pid: process.pid, mcp_start: start, parent_pid: provider, parent_start: providerStart, agent, generation: null });
  let k = 0;
  const bind = (agent: string, sid: string, holderSid = sid) => {
    leases.claim(agent, { pid: process.pid, start: "fixture", keyFp: `aaaa-bbbb-cccc-10${65 + ++k}`, cli: "claude", sessionId: holderSid });
    node.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at) VALUES (?,?,?,?,?,NULL,0,?)")
      .run(agent, "claude", sid, project, process.pid, new Date().toISOString());
  };
  const leaseRows = () => node.store.db.prepare("SELECT name,token,session_id FROM identity_leases ORDER BY name").all();
  const join1 = (sid: string, cleo = "ses_cleo_1") => rpc("session.join", { cli: "claude", harness_session_id: sid, cleo_session_id: cleo });

  // AC1: a bound session joins and gets its mailbox and seat epoch; a repeat is idempotent.
  bind("joiner", "S-old");
  control("S-old", "joiner");
  const leasesBefore = leaseRows();
  const first = await join1("S-old");
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.deepEqual(first.data, { mailbox: "joiner", seat_epoch: 0, harness_session_id: "S-old", cleo_session_id: "ses_cleo_1" });
  assert.deepEqual((await join1("S-old")).data, first.data, "a repeated join answers the same");
  assert.equal(cleoSessionOf(node, "claude", "S-old"), "ses_cleo_1", "the CLEO session id is recorded beside the binding");

  // AC2: `claude --resume` continued under S-new before the server followed: the hooks' hint names S-new under this provider.
  recordSessionHint(node.store, "claude", process.pid, start, "S-new");
  const resumed = await join1("S-new", "ses_cleo_2");
  assert.deepEqual(resumed.data, { mailbox: "joiner", seat_epoch: 0, harness_session_id: "S-new", cleo_session_id: "ses_cleo_2" });
  assert.deepEqual(leaseRows(), leasesBefore, "no second lease, and the lease itself never moved");
  assert.equal(cleoSessionOf(node, "claude", "S-new"), "ses_cleo_2");

  // Unproven: no server answers for the session, or one does but the caller is not inside its provider process.
  const none = await join1("S-nobody");
  assert.deepEqual([none.ok, none.error?.code, none.error?.outcome], [false, "E_SESSION_MISMATCH", "none"]);
  const { spawn: spawnChild } = await import("node:child_process");
  const other = spawnChild("/bin/sleep", ["30"], { stdio: "ignore" });
  const exited = new Promise<void>((r) => other.once("exit", () => r()));
  t.after(async () => { other.kill("SIGKILL"); await Promise.race([exited, sleep(2000)]); });
  let otherStart: string | null = null;
  for (let i = 0; i < 50 && !otherStart; i++) { otherStart = inspectLeaseProcess(other.pid!).start; if (!otherStart) await sleep(20); }
  control("S-foreign", "", other.pid!, otherStart!);
  const foreign = await join1("S-foreign");
  assert.deepEqual([foreign.ok, foreign.error?.code, foreign.error?.outcome], [false, "E_SESSION_MISMATCH", "none"]);
  assert.equal(cleoSessionOf(node, "claude", "S-foreign"), null, "a refused join records nothing");

  // Unbound: proven, holds nothing: null, and nothing is claimed or bound.
  control("S-unbound", "");
  const unbound = await join1("S-unbound");
  assert.deepEqual(unbound.data, { mailbox: null, seat_epoch: null, harness_session_id: "S-unbound", cleo_session_id: "ses_cleo_1" });
  assert.deepEqual(leaseRows(), leasesBefore, "an unbound join claims nothing");
  assert.equal(node.store.db.prepare("SELECT 1 FROM sessions WHERE session_id='S-unbound'").get(), undefined, "and binds nothing");

  // The T1045 negative: this session's row still names lost-box, but another session holds its live lease now.
  bind("lost-box", "S-lost", "S-elsewhere");
  control("S-lost", "lost-box");
  assert.deepEqual((await join1("S-lost")).data, { mailbox: null, seat_epoch: null, harness_session_id: "S-lost", cleo_session_id: "ses_cleo_1" });

  assert.equal((await rpc("session.join", { cli: "claude", harness_session_id: "S-old", cleo_session_id: "bad id!" })).error?.code, "USAGE_ERROR");
});
