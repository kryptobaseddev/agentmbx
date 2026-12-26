// T326: a resumed Claude start hands its MCP servers a temporary session id, then rewrites ~/.claude/sessions/<pid>.json
// to the resumed conversation's id. A mailbox registered after that switch must follow the id the file names.
import { sendLeased } from "./helpers/leased-send.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { procStart } from "../src/proc.ts";
import { identityControlKey, publishIdentityControl } from "../src/identity-control.ts";
import { recordSessionHint, registerIdentity } from "../src/registry.ts";

// The test process plays Claude: the MCP server and the hooks are its children, so their parent pid is process.pid.
// `before` sets up what earlier sessions left in the store, before this Claude process starts.
// `resumedStart` is what SessionStart says under the resumed id while the live server is still unbound (T610).
async function resumedClaude(t: TestContext, before?: (n: MbxNode) => void, resumedStart: RegExp = /no mailbox identity yet/) {
  const home = mkdtempSync(join(tmpdir(), "mbx-resume-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-resume-home-"));
  const n = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "resume-test", version: "1" });
  t.after(async () => { await client.close(); n.close(); for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const sessions = join(fakeHome, ".claude/sessions"); mkdirSync(sessions, { recursive: true });
  const file = join(sessions, `${process.pid}.json`);
  const write = (sid: string) => writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: sid }));
  const remove = () => rmSync(file, { force: true });
  const env: Record<string, string> = { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string>;
  delete env.MBX_AGENT; delete env.MBX_ROLE;
  const cli = (args: string[], input?: unknown) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args],
    { input: input === undefined ? "" : JSON.stringify(input), encoding: "utf8", timeout: 10_000, env });
  const hook = (event: string, sid: string) => cli(["hook", event, "--cli", "claude"], { session_id: sid, cwd: process.cwd() });
  const status = (sid: string) => cli(["status", "--cli", "claude", "--session", sid, "--json"]);
  before?.(n);
  // Claude starts a resumed conversation under a temporary id and starts its MCP servers with that id.
  write("temporary-at-start");
  assert.match(hook("session-start", "temporary-at-start").stdout, /no mailbox identity yet/);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  assert.equal(((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string | null }).agent, null);
  // Then it switches to the resumed conversation's id; the hooks see that id while the session is still unbound.
  write("resumed");
  assert.match(hook("session-start", "resumed").stdout, resumedStart);
  assert.equal(hook("prompt", "resumed").status, 0);
  return { n, client, hook, status, write, remove };
}

test("a mailbox registered after a resumed start binds the resumed session id (T326)", async t => {
  const { n, client, hook, status } = await resumedClaude(t);
  const reg = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-dev", role: "developer" } });
  assert.notEqual(reg.isError, true, JSON.stringify(reg.content));
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["resumed"]);
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='orbit-dev'").get()?.session_id, "resumed");
  sendLeased(n, { from: "sender", to: ["orbit-dev"], subject: "s", body: "b", kind: "request" });
  assert.match(hook("prompt", "resumed").stdout, /1 unread/);
  const s = status("resumed"); assert.equal(s.status, 0, s.stderr);
  assert.equal(JSON.parse(s.stdout).agent, "orbit-dev");
  // The temporary id is not the session any more, and an id the provider's file does not name never rebinds the holder.
  assert.notEqual(status("temporary-at-start").status, 0);
  const forged = hook("prompt", "someone-else"); assert.equal(forged.status, 0, forged.stderr); assert.doesNotMatch(forged.stdout, /unread/);
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["resumed"]);
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
});

test("a session id another live process has bound is never taken over (T326)", async t => {
  const { n, client, write } = await resumedClaude(t);
  const reg = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-dev", role: "developer" } });
  assert.notEqual(reg.isError, true, JSON.stringify(reg.content));
  const other = spawn("sleep", ["60"]); t.after(() => { other.kill(); });
  n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at,pid_start) VALUES ('someone','claude','taken',NULL,?,NULL,0,?,?)")
    .run(other.pid!, new Date().toISOString(), procStart(other.pid!));
  write("taken");
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["resumed"]);
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='orbit-dev'").get()?.session_id, "resumed");
});

test("a held mailbox follows a later session-id switch without any hook (T326)", async t => {
  const { n, client, status, write } = await resumedClaude(t);
  const reg = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-dev", role: "developer" } });
  assert.notEqual(reg.isError, true, JSON.stringify(reg.content));
  // /clear or compaction rewrites the file; the next mbx call (as the heartbeat would) moves the binding to that id.
  write("after-clear");
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["after-clear"]);
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='orbit-dev'").get()?.session_id, "after-clear");
  const s = status("after-clear"); assert.equal(s.status, 0, s.stderr);
  assert.equal(JSON.parse(s.stdout).agent, "orbit-dev");
});

test("a missing session file is a no-op: the binding stays where it is (T326)", async t => {
  const { n, client, status, remove } = await resumedClaude(t);
  const reg = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-dev", role: "developer" } });
  assert.notEqual(reg.isError, true, JSON.stringify(reg.content));
  remove();
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["resumed"]);
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='orbit-dev'").get()?.session_id, "resumed");
  const s = status("resumed"); assert.equal(s.status, 0, s.stderr);
  assert.equal(JSON.parse(s.stdout).agent, "orbit-dev");
});

test("the control endpoint of another live window's unbound session is never taken over (T326)", async t => {
  const { n, client, write } = await resumedClaude(t);
  // A second window resumed the same conversation and holds no mailbox: it publishes a control endpoint but no sessions row.
  const other = spawn("sleep", ["60"]); t.after(() => { other.kill(); });
  const start = procStart(other.pid!) ?? "unknown";
  publishIdentityControl(n.store, { v: 1, cli: "claude", session_id: "taken", lease_session_id: "taken", control_key: "other-window",
    mcp_pid: other.pid!, mcp_start: start, parent_pid: other.pid!, parent_start: start, agent: "", generation: null });
  const endpoint = n.store.get(identityControlKey("claude", "taken"));
  write("taken");
  assert.equal(((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string | null }).agent, null);
  // An owner claim or takeover --session taken still reaches the other window.
  assert.equal(n.store.get(identityControlKey("claude", "taken")), endpoint);
  const reg = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-dev", role: "developer" } });
  assert.notEqual(reg.isError, true, JSON.stringify(reg.content));
  assert.ok(!n.sessionsFor("orbit-dev").some(s => s.session_id === "taken"), "the mailbox is not bound under the other window's id");
  assert.equal(n.store.get(identityControlKey("claude", "taken")), endpoint);
});

test("a crashed session's remembered name comes back once the server follows the resumed id (T326)", async t => {
  const dead = 2 ** 22 + 4242;
  const { n, client, status } = await resumedClaude(t, n => {
    // Before the crash this conversation held orbit-dev; its Claude process is gone and never released the lease.
    registerIdentity(n.store, { name: "orbit-dev", role: "developer" });
    n.keepName("claude", "resumed", "orbit-dev");
    n.bindSession({ agent: "orbit-dev", cli: "claude", session_id: "resumed", pid: dead, cwd: process.cwd() });
    n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)`).run("orbit-dev", "crashed", dead, "ps-utc:Thu Jan 1 00:00:00 2026", "0000-0000-0000-0000", "claude", "resumed", Date.now(), Date.now(), 1_800_000);
  // T610: the resumed id remembers orbit-dev and this Claude's live server will reclaim it on its next call, so the start
  // says Resuming rather than offering a claim or a new registration.
  }, /^(?![\s\S]*no mailbox identity yet)[\s\S]*\[mbx\] Resuming orbit-dev@alpha: this session's mailbox server is still connecting\. Call mbx_whoami/);
  // The server started under the temporary id, which remembers nothing; the resumed id remembers orbit-dev.
  assert.equal(((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string | null }).agent, "orbit-dev");
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => [s.session_id, s.pid]), [["resumed", process.pid]]);
  const lease = n.store.db.prepare("SELECT session_id,holder_pid,token FROM identity_leases WHERE name='orbit-dev'").get() as { session_id: string; holder_pid: number; token: string };
  assert.equal(lease.session_id, "resumed"); assert.notEqual(lease.holder_pid, dead); assert.notEqual(lease.token, "crashed");
  const s = status("resumed"); assert.equal(s.status, 0, s.stderr);
  assert.equal(JSON.parse(s.stdout).agent, "orbit-dev");
});

// T1045: `claude --resume <old>` continues under a new id while its MCP server holds <old>. The server follows the id
// Claude reports (its session file under CLAUDE_CONFIG_DIR, else its hooks' session hint) with the same lease: no second
// lease, no rename. Then name:claude:<new> resolves, so SessionStart, mbx_whoami and status all name the held identity.
async function resumedUnderNewId(t: TestContext, o: { configDir: boolean; rebornHint?: boolean }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-resume-new-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-resume-new-home-"));
  const n = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "resume-new-id", version: "1" });
  t.after(async () => { await client.close(); n.close(); for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const configDir = join(fakeHome, "profile"); mkdirSync(join(configDir, "sessions"), { recursive: true });
  const write = (sid: string) => writeFileSync(join(configDir, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid }));
  const env: Record<string, string> = { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_CLI: "claude", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1", MBX_SESSION_SOCKET: "0" } as Record<string, string>;
  delete env.MBX_AGENT; delete env.MBX_ROLE; delete env.CLAUDE_CONFIG_DIR;
  if (o.configDir) env.CLAUDE_CONFIG_DIR = configDir;
  const cli = (args: string[], input?: unknown) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args],
    { input: input === undefined ? "" : JSON.stringify(input), encoding: "utf8", timeout: 10_000, env });
  const hook = (event: string, sid: string) => cli(["hook", event, "--cli", "claude"], { session_id: sid, cwd: process.cwd(), source: "resume" });
  // Before: this conversation held orbit-dev under the id Orca resumes; that Claude process is gone.
  const dead = 2 ** 22 + 4243;
  registerIdentity(n.store, { name: "orbit-dev", role: "developer" });
  n.keepName("claude", "old-id", "orbit-dev");
  n.bindSession({ agent: "orbit-dev", cli: "claude", session_id: "old-id", pid: dead, cwd: process.cwd() });
  n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)`).run("orbit-dev", "crashed", dead, "ps-utc:Thu Jan 1 00:00:00 2026", "0000-0000-0000-0000", "claude", "old-id", Date.now(), Date.now(), 1_800_000);
  // The resumed process starts on <old>: its file (or, with no readable file, its first hook) names it, and the server binds there.
  if (o.configDir) write("old-id"); else hook("session-start", "old-id");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  const whoami = async () => ((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string | null }).agent;
  assert.equal(await whoami(), "orbit-dev");
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["old-id"]);
  const lease = () => n.store.db.prepare("SELECT token,session_id FROM identity_leases WHERE name='orbit-dev' AND released_at IS NULL").get() as { token: string; session_id: string };
  const token = lease().token;
  if (o.rebornHint) {
    // A hint for this pid recorded by an earlier process with that pid (another birth) names nothing for this one.
    recordSessionHint(n.store, "claude", process.pid, "ps-utc:Thu Jan 1 00:00:00 2026", "new-id");
    assert.equal(await whoami(), "orbit-dev");
    assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["old-id"]);
    assert.equal(n.store.get("name:claude:new-id"), undefined, "a reborn pid's hint never rewrites name:claude:<sid>");
    assert.deepEqual({ ...lease() }, { token, session_id: "old-id" });
    return;
  }
  // Claude continues under a new id: its file says so (when readable) and its unbound hook records the hint.
  if (o.configDir) write("new-id");
  // T1043 + T1045: before the server follows, SessionStart under the new id already names the held identity (its hint).
  const first = hook("session-start", "new-id");
  assert.equal(first.status, 0, first.stderr);
  // With a readable file the hook already sees the rotated binding; with none, T1043's lookup answers through the hint.
  assert.match(first.stdout, o.configDir ? /orbit-dev@alpha/ : /This session holds orbit-dev@alpha \(lead seat epoch \d+\): call mbx_whoami, then mbx_catchup\./);
  assert.doesNotMatch(first.stdout, /no mailbox identity yet|Resume identity unconfirmed|"action":"claim"|"action":"register"/);
  if (!o.configDir) assert.equal(n.store.get("name:claude:new-id"), undefined, "the hook only reads: the server has not followed yet");
  assert.equal(await whoami(), "orbit-dev");
  assert.deepEqual(n.sessionsFor("orbit-dev").map(s => s.session_id), ["new-id"]);
  assert.equal(n.store.get("name:claude:new-id"), "orbit-dev");
  assert.deepEqual({ ...lease() }, { token, session_id: "new-id" }, "the same lease moved: no second lease");
  assert.equal((n.store.db.prepare("SELECT COUNT(*) AS c FROM identity_leases WHERE released_at IS NULL").get() as { c: number }).c, 1);
  assert.match(hook("session-start", "new-id").stdout, /orbit-dev/);
  assert.doesNotMatch(hook("session-start", "new-id").stdout, /no mailbox identity yet/);
  const s = cli(["status", "--cli", "claude", "--session", "new-id", "--json"]); assert.equal(s.status, 0, s.stderr);
  assert.equal(JSON.parse(s.stdout).agent, "orbit-dev");
}

test("T1045 AC2: a resumed Claude under CLAUDE_CONFIG_DIR follows its new id with the same lease", async t => {
  await resumedUnderNewId(t, { configDir: true });
});

test("T1045 AC2: with no readable session file the server follows the hooks' hinted id with the same lease", async t => {
  await resumedUnderNewId(t, { configDir: false });
});

test("T1045 AC3: the server never follows a hint whose pid birth does not match this provider", async t => {
  await resumedUnderNewId(t, { configDir: false, rebornHint: true });
});
