// T1090: a relay shim sends its exec-time env again on every daemon reconnect. The handover snapshot in it (the name it held,
// or the name it had released) predates whatever the conversation did since: after a release of A and a claim of B, a daemon
// swap that drops B's lease must resolve to B (or leave B pending with its reclaim call), never back to A.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { registerIdentity } from "../src/registry.ts";
import { fingerprint, generateKeyPair } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";

const bin = resolve("bin/agentmbx.js");
const DEAD = 2 ** 22 + 7541;
const SID = "1090c0de-0000-4000-8000-000000000001";
const A = "t1090-dev", B = "t1090-secretary";
type Who = { agent: string | null; pending?: string | null };

// A Claude process: its session file names SID, and its child is the mbx server (re-exec env, resumed as after a daemon restart).
const PROVIDER = `
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [sid, entry] = process.argv.slice(1);
const dir = path.join(process.env.HOME, ".claude/sessions"); fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: sid }));
const child = cp.spawn(process.execPath, [entry, "mcp"], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 0));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
`;

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1090-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-t1090-home-"));
  const n = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await Promise.race([c.close(), new Promise(r => setTimeout(r, 5_000))]);
    n.close();
    for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const lease = (name: string, token: string, released: boolean) => n.store.db.prepare(`INSERT INTO identity_leases
    (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(name, token, DEAD, "ps-utc:Thu Jan 1 00:00:00 2026", "0000-0000-0000-0000", "claude", SID, Date.now(), Date.now(), 1_800_000,
      released ? Date.now() : null, released ? "released" : null);
  registerIdentity(n.store, { name: A, role: "dev" });
  registerIdentity(n.store, { name: B, role: "secretary" });
  // The conversation released A (the release deleted its binding), then claimed B (binding B); the old daemon died and its
  // successor released B's lease (the pre-T1082 SIGKILL path).
  lease(A, "released-a", true);
  lease(B, "dropped-b", true);
  n.keepName("claude", SID, B);
  n.bindSession({ agent: B, cli: "claude", session_id: SID, pid: DEAD, cwd: process.cwd() });
  const provider = async (snapshot: Record<string, string>) => {
    const env: Record<string, string> = { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_CLI: "claude", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1",
      MBX_SESSION_SOCKET: "0", MBX_MCP_REEXEC: "1", MBX_MCP_RESUMED: "1", ...snapshot } as Record<string, string>;
    for (const k of ["MBX_AGENT", "MBX_ROLE", "CLAUDE_CONFIG_DIR", "MBX_MCP_PROVIDER_PID", "MBX_MCP_ORIGINAL_PID", "MBX_MCP_HANDOVER_AT"]) delete env[k];
    const c = new Client({ name: "t1090", version: "1" }); clients.push(c);
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", PROVIDER, SID, bin], env }));
    return async () => {
      const r = await c.callTool({ name: "mbx_whoami", arguments: {} });
      return { who: r.structuredContent as Who, text: (r.content as { text: string }[])[0]?.text ?? "" };
    };
  };
  const row = (name: string) => n.store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(name) as { token: string; released_at: number | null };
  return { n, provider, row };
}

// The two snapshots a shim can carry from its handover: A held (parent agent), or A already released (detached).
const snapshots: [string, Record<string, string>][] = [
  ["the released name", { MBX_MCP_DETACHED: JSON.stringify({ base: { agent: A, released: true }, sessions: [] }) }],
  ["the name held at handover", { MBX_MCP_PARENT_AGENT: A }],
];

for (const [label, snapshot] of snapshots) test(`AC1: a daemon reconnect whose snapshot carries ${label} resolves to the latest claim, never to it (T1090)`, async t => {
  const { provider, row } = setup(t);
  const { who, text } = await (await provider(snapshot))();
  assert.equal(who.agent, B, `${text} ${JSON.stringify(who)}`);
  assert.doesNotMatch(text, new RegExp(A));
  assert.equal(row(B).released_at, null, "B is held again");
  assert.equal(row(A).token, "released-a", "the released A is never claimed");
  assert.notEqual(row(A).released_at, null);
});

for (const [label, snapshot] of snapshots) test(`AC2: with B held elsewhere the session is unbound, naming B and its reclaim call, never A (${label}) (T1090)`, async t => {
  const { n, provider, row } = setup(t);
  // Another live session (this test process, as a codex thread) took B meanwhile: the reconnect cannot take it back.
  const me = inspectLeaseProcess(process.pid);
  assert.ok(me.start);
  new IdentityLeases(n.store).claim(B, { pid: process.pid, start: me.start, cli: "codex", sessionId: "t1090-other", keyFp: fingerprint(generateKeyPair().publicKey) });
  const { who, text } = await (await provider(snapshot))();
  assert.equal(who.agent, null, JSON.stringify(who));
  assert.equal(who.pending, B, JSON.stringify(who));
  assert.ok(text.includes(`mbx_identity {"action":"claim","name":"${B}"}`), text);
  assert.doesNotMatch(text, new RegExp(A));
  assert.equal(row(A).token, "released-a");
});
