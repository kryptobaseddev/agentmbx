// T1082: a daemon that dies hard (SIGKILL: no detach, no carried keys) is not a session end either. Every live relayed connector
// re-registers with the next daemon and keeps its lease token (an atomic same-holder adoption, never release-then-claim), for a
// single-session harness (claude) and the shared transports (opencode, agy, codex). And carried-key files a dead or reborn pid left
// behind are deleted at daemon start.
import "./helpers/write-lock-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { carryKeys } from "../src/mcp-handover.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { fingerprint, generateKeyPair } from "../src/crypto.ts";
import { captureWakeIdentity } from "../src/wake-identity.ts";

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test("T1082 T1109: a SIGKILLed daemon keeps every live relayed session's lease token (claude, opencode, agy, codex)", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-sigkill-")), home = join(root, "mail"), launcher = join(root, "agentmbx"), daemonJs = join(root, "daemon.mjs");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  writeFileSync(daemonJs, `import { MbxNode } from ${JSON.stringify(pathToFileURL(resolve("src/node.ts")).href)};
import { startMcpRelay } from ${JSON.stringify(pathToFileURL(resolve("src/mcp-relay.ts")).href)};
startMcpRelay(new MbxNode(process.env.MBX_HOME, { host: "alpha" }));
process.stdout.write("ready\\n");
setInterval(() => {}, 1 << 30);
`);
  const base = { ...process.env, HOME: root, MBX_HOME: home, MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete base.AGENTMBX_DEV; delete base.MBX_AGENT; delete base.CLAUDE_CONFIG_DIR; delete base.CLAUDE_CODE_MESSAGING_SOCKET;
  const daemons: ChildProcess[] = [];
  const startDaemon = async () => {
    const d = spawn(process.execPath, [daemonJs], { env: base, stdio: ["ignore", "pipe", "inherit"] });
    daemons.push(d);
    await new Promise<void>((ok, fail) => { d.stdout!.once("data", () => ok()); d.once("exit", (c) => fail(new Error(`daemon exited ${c}`))); });
    return d;
  };
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    for (const d of daemons) if (d.exitCode === null && d.signalCode === null) d.kill("SIGKILL"); // only the pids this test spawned
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const first = await startDaemon();

  const sessions = [
    { cli: "claude", name: "sigkill-alpha", meta: undefined },
    { cli: "opencode", name: "sigkill-beta", meta: { "ai.opencode/sessionID": "ses_T1082sigkill" } },
    { cli: "agy", name: "sigkill-gamma", meta: { "antigravity.google/conversation_id": "0c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5" } },
    { cli: "codex", name: "sigkill-delta", meta: { threadId: "44444444-4444-4444-8444-444444444444" } },
  ] as const;
  const call = (c: Client, name: string, args: Record<string, unknown>, meta?: Record<string, string>) =>
    c.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, { timeout: 90_000 });
  const live: { client: Client; name: string; meta?: Record<string, string>; shim: number }[] = [];
  for (const s of sessions) {
    const client = new Client({ name: `sigkill-${s.cli}`, version: "1" });
    clients.push(client);
    const transport = new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env: { ...base, MBX_MCP_RELAY: "1", MBX_CLI: s.cli }, stderr: "ignore" });
    await client.connect(transport);
    const r = await call(client, "mbx_identity", { action: "register", name: s.name, role: "dev" }, s.meta);
    assert.notEqual(r.isError, true, `${s.cli}: ${text(r)}`);
    live.push({ client, name: s.name, meta: s.meta, shim: transport.pid! });
  }
  const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true });
  t.after(() => db.close());
  const lease = (name: string) => db.prepare("SELECT token, holder_pid, holder_start, cli, session_id, released_at FROM identity_leases WHERE name=?").get(name) as
    { token: string; holder_pid: number; holder_start: string; cli: string; session_id: string; released_at: number | null } | undefined;
  const audits = (event: string, name: string) => Number(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE event=? AND json_extract(detail,'$.name')=?").get(event, name)?.n);
  const before = new Map(live.map(l => [l.name, lease(l.name)]));
  for (const l of live) assert.ok(before.get(l.name)?.released_at === null && before.get(l.name)?.holder_pid === l.shim, JSON.stringify(before.get(l.name)));
  const codex = live.find(l => l.meta?.threadId)!;
  const observer = new MbxNode(home, { host: "alpha" });
  t.after(() => observer.close());
  const wakeKey = () => {
    const session = observer.sessionsFor(codex.name).find(s => s.cli === "codex" && s.session_id === codex.meta!.threadId);
    assert.ok(session, "the original Codex thread is still registered");
    assert.ok(captureWakeIdentity(observer, session), "the thread can still receive a wake");
    return session.session_key;
  };
  const checkTransport = async () => {
    // A call without thread metadata must not displace the conversation's key.
    const key = wakeKey();
    const who = await call(codex.client, "mbx_whoami", {});
    assert.equal((who.structuredContent as { agent: string }).agent, codex.name);
    assert.equal(wakeKey(), key);
    return key;
  };
  const originalKey = await checkTransport();
  const sent = await call(live[0].client, "mbx_send", { to: [codex.name], kind: "status", subject: "T1109 pending", body: "Queued before the restart" });
  assert.notEqual(sent.isError, true, text(sent));

  // The daemon dies hard: no detach runs, so no carried keys exist for the next one.
  first.kill("SIGKILL");
  await new Promise(r => first.exitCode !== null || first.signalCode !== null ? r(null) : first.once("exit", r));
  assert.equal(first.signalCode, "SIGKILL");
  for (const l of live) assert.equal(existsSync(join(home, "mcp-handover", `${l.shim}.keys.json`)), false, "a SIGKILLed daemon carried no keys");
  await sleep(300);
  await startDaemon();

  for (const l of live) {
    const who = text(await call(l.client, "mbx_whoami", {}, l.meta));
    assert.match(who, new RegExp(l.name), `whoami after the SIGKILL restart: ${who}`);
    if (l === codex) assert.notEqual(await checkTransport(), originalKey, "the daemon adopted a new key");
    const was = before.get(l.name)!, now = lease(l.name)!;
    assert.deepEqual({ ...now }, { ...was }, `${l.name}: same token, holder and session; never released`);
    assert.equal(audits("identity.release", l.name), 0, `${l.name}: no release`);
    assert.equal(audits("identity.claim", l.name), 1, `${l.name}: no release-then-claim`);
    assert.equal(audits("identity.adopt", l.name), 1, `${l.name}: one same-holder adoption`);
    // The adopted key acts: a renew under the adopted lease goes through (mbx_inbox needs the bound identity).
    const inbox = await call(l.client, "mbx_inbox", {}, l.meta);
    assert.notEqual(inbox.isError, true, `${l.name}: ${text(inbox)}`);
    if (l === codex) assert.match(text(inbox), /T1109 pending/);
  }
});

test("T1082: carried-key files of a dead pid or another birth are deleted at daemon start; a live shim's own are kept", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-sweepkeys-")), home = join(root, "mail");
  const node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const dead = spawn("/bin/sh", ["-c", "exit 0"]);
  await new Promise(r => dead.once("exit", r));
  const own = inspectLeaseProcess(process.pid).start!;
  assert.ok(own, "this process's birth is readable");
  const key = generateKeyPair();
  carryKeys(home, { pid: dead.pid!, start: own, base: key, sessions: {} });
  carryKeys(home, { pid: process.pid, start: own, base: key, sessions: {} });
  const reborn = spawn("/bin/sleep", ["30"]);
  t.after(() => { reborn.kill("SIGKILL"); });
  carryKeys(home, { pid: reborn.pid!, start: "ps-utc:Thu Jan  1 00:00:00 1970", base: key, sessions: {} });
  const file = (pid: number) => join(home, "mcp-handover", `${pid}.keys.json`);
  const relay = startMcpRelay(node, { peer: async () => false });
  relay.stop();
  assert.equal(existsSync(file(dead.pid!)), false, "a dead pid's keys are deleted");
  assert.equal(existsSync(file(reborn.pid!)), false, "a live pid of another birth does not keep them");
  assert.equal(existsSync(file(process.pid)), true, "a live shim of that same birth keeps its keys for its next server");
});

test("T1082: adoption without carried keys needs the same pid, birth, cli and session; anything else never inherits the lease", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-adopt-")), node = new MbxNode(join(root, "mail"), { host: "alpha" });
  t.after(() => { node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const leases = new IdentityLeases(node.store, { inspect: (pid) => pid === 4242 ? { alive: true, start: "b1" } : { alive: false, start: null } });
  const fp = () => fingerprint(generateKeyPair().publicKey);
  const holder = { pid: 4242, start: "b1", keyFp: fp(), cli: "opencode", sessionId: "ses_one" };
  const row = leases.claim("adopt-dev", holder);
  for (const other of [{ sessionId: "ses_two" }, { cli: "agy" }, { start: "b2" }, { pid: 4343 }])
    assert.equal(leases.adopt("adopt-dev", row.token, { ...holder, ...other, keyFp: fp() }), false, JSON.stringify(other));
  assert.equal(leases.adopt("adopt-dev", "not-the-token", { ...holder, keyFp: fp() }), false, "another token");
  const keyFp = fp();
  assert.equal(leases.adopt("adopt-dev", row.token, { ...holder, keyFp }), true);
  const after = node.store.db.prepare("SELECT token,key_fp,released_at FROM identity_leases WHERE name='adopt-dev'").get() as { token: string; key_fp: string; released_at: number | null };
  assert.deepEqual({ ...after }, { token: row.token, key_fp: keyFp, released_at: null });
  assert.throws(() => leases.claim("adopt-dev", { ...holder, sessionId: "ses_two", keyFp: fp() }), /already has a holder/);
});
