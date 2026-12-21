// T929: MBXRPC1 on the daemon's control socket answers the CLI's --json data, for the caller its peer credentials name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { parseRpcLine, RPC_DEADLINE_MAX_MS } from "../src/daemon-rpc.ts";

const enc = (o: unknown) => `MBXRPC1 ${Buffer.from(JSON.stringify(o)).toString("base64")}\n`;

test("parseRpcLine refuses bad input with outcome none before anything runs", () => {
  const code = (line: string) => { try { parseRpcLine(line); return "parsed"; } catch (e) { return (e as { rpc: { error: { code: string; outcome: string } } }).rpc.error.code; } };
  assert.equal(code("MBXRPC1 !!!"), "E_RPC_MALFORMED");
  assert.equal(code(`MBXRPC1 ${Buffer.from("[1]").toString("base64")}`), "E_RPC_MALFORMED");
  assert.equal(code(`MBXRPC1 ${Buffer.from("{nope").toString("base64")}`), "E_RPC_MALFORMED");
  assert.equal(code(enc({ v: 2, id: 1, verb: "version" })), "E_RPC_VERSION");
  assert.equal(code(enc({ v: 1, id: 1, verb: "rm -rf" })), "E_RPC_VERB");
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

test("MBXRPC1 serves every verb with the CLI's --json data for the peer's own lease", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-rpc-")), home = join(root, "mail"), launcher = join(root, "agentmbx"), project = join(root, "proj");
  mkdirSync(project);
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  writeFileSync(join(root, "caller.mjs"), CALLER);
  const node = new MbxNode(home, { host: "alpha" });
  node.registerAgent("peer");
  const relay = startMcpRelay(node);
  const client = new Client({ name: "rpc-test", version: "1" });
  const iso = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg", "config"), XDG_DATA_HOME: join(root, "xdg", "data"), XDG_STATE_HOME: join(root, "xdg", "state"),
    MBX_HOME: home, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" };
  let caller: ChildProcessWithoutNullStreams | undefined;
  t.after(async () => { caller?.kill(); await client.close().catch(() => {}); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, ...iso, MBX_MCP_RELAY: "1", MBX_AGENT: "relayed", MBX_CLI: "claude" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  await client.connect(new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" }));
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
  assert.ok(v.verbs.includes("search.tasks") && v.verbs.length === 9);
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

  // mail for the caller, then the read verbs: byte-identical data.
  node.send({ from: "peer", to: ["relayed"], subject: "T7 for you", body: "about T7", kind: "request", needs_reply: true, refs: [] } as unknown as Parameters<MbxNode["send"]>[0]);
  assert.deepEqual(data(await rpc("inbox", { as: "relayed" })), await cliJson("inbox", "--as", "relayed", "--json"));
  assert.deepEqual(data(await rpc("inbox", { as: "relayed", all: true, limit: 5, needs_reply: true })), await cliJson("inbox", "--as", "relayed", "--all", "--limit", "5", "--needs-reply", "--json"));
  assert.deepEqual(data(await rpc("status", { cli: "claude" })), await cliJson("status", "--cli", "claude", "--json", "--schema", "mbx.status/v1"));
  assert.deepEqual(data(await rpc("status", { cli: "claude", session: lease.session_id })),
    await cliJson("status", "--cli", "claude", "--session", lease.session_id, "--json", "--schema", "mbx.status/v1"));
  // identity list stamps the time it looked (observed_at); everything else is the same snapshot.
  const observed = (o: unknown) => ({ ...(o as Record<string, unknown>), observed_at: typeof (o as { observed_at?: unknown }).observed_at });
  assert.deepEqual(observed(data(await rpc("identity.list", { all: true }))), observed(await cliJson("identity", "list", "--all", "--json")));
  assert.deepEqual(observed(data(await rpc("identity.list", { project }))), observed(await cliJson("identity", "list", "--project", project, "--json")));
  assert.equal(data(await rpc("agents")), (await cli("agents")).stdout);
  assert.deepEqual(data(await rpc("search.tasks", { as: "relayed", tasks: "T7,T8", project })),
    await cliJson("search", "--as", "relayed", "--tasks", "T7,T8", "--project", project, "--json"));

  // identity release / claim through the session's MCP holder: same receipt both ways (ids and times aside).
  const receipt = (o: unknown) => { const r = o as Record<string, unknown>; return JSON.stringify({ action: r.action, name: r.name, status: r.status, outcome: r.outcome, keys: Object.keys(r).sort() }); };
  const sel = { cli: "claude", session: lease.session_id };
  const relRpc = data(await rpc("identity.release", sel));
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
    [enc({ v: 1, id: 1, verb: "send.all", args: sendArgs }), "E_RPC_VERB"], [enc({ v: 1, id: 1, verb: "send", args: { ...sendArgs, pid: 1 } }), "E_RPC_ARGS"],
    [`MBXRPC1 ${"A".repeat((1 << 20) + 8)}\n`, "E_RPC_TOO_LARGE"]] as const) {
    const r = JSON.parse(Buffer.from((await ask({ rpc: line })).out as string, "base64").toString("utf8")) as Res;
    assert.equal(r.ok, false);
    assert.equal(r.error!.code, want);
    assert.equal(r.error!.outcome, "none");
  }
  assert.equal((node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, before, "no refused request wrote a message");

  // A busy store: E_BUSY with outcome none, and nothing written.
  const locker = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE"); process.stdout.write("locked\\n"); setTimeout(() => { db.exec("COMMIT"); db.close(); }, 3000);`, join(home, "mbx.db")]);
  await new Promise<void>((res) => locker.stdout.once("data", () => res()));
  const busy = await rpc("send", { ...sendArgs, idempotency_key: "k-busy" }, { deadline_ms: 1000 });
  await new Promise((res) => locker.once("exit", res));
  assert.equal(busy.ok, false, JSON.stringify(busy));
  assert.equal(busy.error!.code, "E_BUSY");
  assert.equal(busy.error!.outcome, "none");
  assert.equal((node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, before);
  assert.equal(node.store.get("idem:relayed:k-busy"), undefined);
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
