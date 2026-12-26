// T1075: a mailbox follows its harness's durable conversation id across a crash. When two resumed conversations remember one
// seat, the one whose durable id the binding records wins in either order; the other is told who holds it. A crashed holder's
// own conversation reclaims at once. An id that is not proven (a session file of another process birth, a hook of another
// process) moves nothing.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { registerIdentity } from "../src/registry.ts";
import { heldByResumedConversation } from "../src/identity-control.ts";
import { claudeSessionId } from "../src/proc.ts";

const bin = resolve("bin/agentmbx.js");
const DEAD = 2 ** 22 + 7531;
type Who = { agent: string | null; code?: string; held_by?: { cli: string; session: string }; reason?: string | null };

// A harness process: it records its own session id the way its cli does (Claude's session file with its birth, Grok's
// registry row, Kimi's SessionStart hook), then runs `agentmbx mcp` as its child, so the server's parent pid is this process.
const PROVIDER = `
const fs = require("fs"), path = require("path"), cp = require("child_process");
const [cli, sid, birth, entry] = process.argv.slice(1);
if (cli === "claude") {
  const dir = path.join(process.env.HOME, ".claude/sessions"); fs.mkdirSync(dir, { recursive: true });
  // Claude records its birth as a UTC lstart with no prefix, whatever the host's zone.
  const lstart = cp.execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC" } }).trim();
  fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: sid,
    procStart: birth === "wrong" ? "Thu Jan  1 00:00:00 2026" : lstart }));
}
if (cli === "grok") {
  const f = process.env.MBX_GROK_SESSIONS_FILE; let rows = []; try { rows = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  rows.push({ session_id: sid, pid: process.pid, cwd: process.cwd(), opened_at: new Date().toISOString() });
  fs.writeFileSync(f, JSON.stringify(rows));
}
if (cli === "kimi") cp.spawnSync(process.execPath, [entry, "hook", "session-start", "--cli", "kimi"],
  { input: JSON.stringify({ session_id: sid, cwd: process.cwd() }), env: process.env, timeout: 10000 });
const child = cp.spawn(process.execPath, [entry, "mcp"], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 0));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
`;

function setup(t: TestContext, cli: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-durable-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-durable-home-"));
  const n = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await Promise.race([c.close(), new Promise(r => setTimeout(r, 5_000))]);
    n.close();
    for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env: Record<string, string> = { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_CLI: cli, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1",
    MBX_GROK_SESSIONS_FILE: join(fakeHome, "grok-sessions.json"),
    TZ: "America/Los_Angeles" } as Record<string, string>; // a non-UTC host: Claude's UTC procStart must still match
  for (const k of ["MBX_AGENT", "MBX_ROLE", "CLAUDE_CONFIG_DIR"]) delete env[k];
  /** A conversation that held `name` before the crash: its binding, its session row and its lease, whose holder is gone. */
  const crashed = (name: string, sid: string, o: { released?: boolean } = {}) => {
    registerIdentity(n.store, { name, role: "secretary" });
    n.keepName(cli, sid, name);
    n.bindSession({ agent: name, cli, session_id: sid, pid: DEAD, cwd: process.cwd() });
    n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(name, "crashed", DEAD, "ps-utc:Thu Jan 1 00:00:00 2026", "0000-0000-0000-0000", cli, sid, Date.now(), Date.now(), 1_800_000,
      o.released ? Date.now() : null, o.released ? "released" : null);
  };
  /** A harness process for conversation `sid`, with its own mbx server. */
  const provider = async (sid: string, birth = "own") => {
    const c = new Client({ name: `${cli}-${sid}`, version: "1" }); clients.push(c);
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", PROVIDER, cli, sid, birth, bin], env }));
    return async () => (await c.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as Who;
  };
  /** One shared transport (Codex, OpenCode, Antigravity): each call names its conversation in per-call metadata. */
  const transport = async (meta: (sid: string) => Record<string, unknown>) => {
    const c = new Client({ name: cli, version: "1" }); clients.push(c);
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
    return async (sid: string) => (await c.callTool({ name: "mbx_whoami", arguments: {}, _meta: meta(sid) })).structuredContent as Who;
  };
  const hook = (event: string, input: Record<string, unknown>) => spawnSync(process.execPath, [bin, "hook", event, "--cli", cli],
    { input: JSON.stringify({ cwd: process.cwd(), ...input }), encoding: "utf8", timeout: 10_000, env });
  const lease = (name: string) => n.store.db.prepare("SELECT token,session_id,released_at FROM identity_leases WHERE name=?").get(name) as
    { token: string; session_id: string; released_at: number | null };
  return { n, env, crashed, provider, transport, hook, lease };
}

const heldBy = (w: Who, cli: string, session: string) => {
  assert.equal(w.agent, null, JSON.stringify(w));
  assert.equal(w.code, "MAILBOX_HELD_BY_RESUMED_CONVERSATION", JSON.stringify(w));
  assert.deepEqual(w.held_by, { cli, session });
  assert.match(w.reason ?? "", new RegExp(`MAILBOX_HELD_BY_RESUMED_CONVERSATION: \\S+ follows its recorded conversation \\(${cli} session ${session}\\)`));
};

test("Claude: after a crash the recorded conversation wins its seat; the other resumed one is told, and a forged id takes nothing (T1075)", async t => {
  const { n, crashed, provider, hook, lease } = setup(t, "claude");
  const winner = "ddc09244-af68-4b39-a757-78a7c27288e2", loser = "2af4c7e3-0000-4000-8000-000000000001";
  crashed("axiom-secretary", winner);
  n.keepName("claude", loser, "axiom-secretary"); // an older conversation that once held the seat still remembers it
  // The other conversation resumes first: it does not take the seat, and says who has it.
  const loserWho = await provider(loser);
  heldBy(await loserWho(), "claude", winner);
  assert.equal(lease("axiom-secretary").token, "crashed", "the loser claimed nothing");
  // Its SessionStart says so, instead of the unconfirmed-resume guidance.
  const start = hook("session-start", { session_id: loser, source: "resume" });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /MAILBOX_HELD_BY_RESUMED_CONVERSATION: axiom-secretary@alpha follows its recorded conversation \(claude session ddc09244/);
  assert.doesNotMatch(start.stdout, /unconfirmed|Resuming|This session holds/);
  // A session file naming the winner but recording another process birth is not proof: that server stays unbound.
  const forged = await provider(winner, "wrong");
  assert.equal((await forged()).agent, null);
  assert.equal(lease("axiom-secretary").token, "crashed", "a forged id claimed nothing");
  // The recorded conversation resumes with its durable id: rebound on its first call, at once (its holder is dead, no
  // release needed), under the same id and one session row, no second lease.
  const winnerWho = await provider(winner);
  const w = await winnerWho();
  assert.equal(w.agent, "axiom-secretary", JSON.stringify(w));
  const l = lease("axiom-secretary");
  assert.equal(l.session_id, winner); assert.notEqual(l.token, "crashed"); assert.equal(l.released_at, null);
  assert.deepEqual(n.sessionsFor("axiom-secretary").map(s => s.session_id), [winner]);
  assert.equal(n.store.db.prepare("SELECT COUNT(*) c FROM sessions WHERE session_id GLOB 'mcp-*' AND agent='axiom-secretary'").get()!.c, 0);
  // The loser still holds nothing and is still told, now that the winner is live; a forged hook moves nothing.
  heldBy(await loserWho(), "claude", winner);
  assert.equal(hook("prompt", { session_id: winner }).status, 0);
  assert.equal(lease("axiom-secretary").session_id, winner);
  assert.equal((await forged()).agent, null);
});

test("Claude: a crashed holder's own conversation reclaims at once, also after a retire kept its binding (T1075)", async t => {
  const { crashed, provider, lease } = setup(t, "claude");
  crashed("orbit-dev", "conv-crashed");
  crashed("orbit-ops", "conv-retired", { released: true });
  assert.equal((await (await provider("conv-crashed"))()).agent, "orbit-dev");
  assert.equal((await (await provider("conv-retired"))()).agent, "orbit-ops");
  assert.equal(lease("orbit-dev").session_id, "conv-crashed"); assert.equal(lease("orbit-ops").session_id, "conv-retired");
});

for (const cli of ["grok", "kimi"]) test(`${cli}: the recorded conversation wins its seat in either order; the other is told (T1075)`, async t => {
  const { n, crashed, provider, lease } = setup(t, cli);
  const winner = "conv_winner", loser = "conv_loser";
  crashed("shared-seat", winner);
  n.keepName(cli, loser, "shared-seat");
  const loserWho = await provider(loser);
  heldBy(await loserWho(), cli, winner);
  assert.equal(lease("shared-seat").token, "crashed");
  const winnerWho = await provider(winner);
  assert.equal((await winnerWho()).agent, "shared-seat");
  assert.equal(lease("shared-seat").session_id, winner);
  heldBy(await loserWho(), cli, winner);
});

const shared: [string, (sid: string) => Record<string, unknown>, string, string][] = [
  ["codex", sid => ({ threadId: sid }), "01a0e578-d883-7e93-92e3-fbef626be300", "01a0e4c4-0f62-7ae1-8c1f-618c71fe02ee"],
  ["opencode", sid => ({ sessionID: sid }), "ses_winner", "ses_loser"],
  ["agy", sid => ({ "antigravity.google/conversation_id": sid }), "3c2f1d0e-1111-4222-8333-444455556666", "3c2f1d0e-7777-4888-9999-aaaabbbbcccc"],
];
for (const [cli, meta, winner, loser] of shared) test(`${cli}: two conversations on one transport, exactly one wins the recorded seat (T1075)`, async t => {
  const { n, crashed, transport, lease } = setup(t, cli);
  crashed("shared-seat", winner);
  n.keepName(cli, loser, "shared-seat");
  const who = await transport(meta);
  heldBy(await who(loser), cli, winner);
  assert.equal(lease("shared-seat").token, "crashed");
  assert.equal((await who(winner)).agent, "shared-seat");
  assert.equal(lease("shared-seat").session_id, winner);
  heldBy(await who(loser), cli, winner);
});

test("a mailbox the recorded conversation explicitly released is no longer held for it (T1075)", async t => {
  const { n, crashed, provider } = setup(t, "claude");
  crashed("orbit-dev", "conv-old", { released: true });
  n.store.db.prepare("DELETE FROM kv WHERE k='name:claude:conv-old'").run(); // an explicit release deletes the binding
  n.keepName("claude", "conv-new", "orbit-dev");
  assert.equal((await (await provider("conv-new"))()).agent, "orbit-dev");
});

test("a lease's own id is never held against it, and Claude's UTC procStart matches on a non-UTC host (T1075)", t => {
  const { n, crashed } = setup(t, "claude");
  crashed("orbit-dev", "mcp-4242"); // a server restarted with its carried key, still on its provisional id
  n.keepName("claude", "mcp-4242", "orbit-dev");
  assert.equal(heldByResumedConversation(n.store, "orbit-dev", "claude", "mcp-4242"), null);
  // Claude's writer format: a UTC lstart, no prefix. The live start here is a local-zone lstart of the same moment.
  const dir = mkdtempSync(join(tmpdir(), "mbx-durable-cfg-")), prior = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, TZ: process.env.TZ };
  t.after(() => { for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } rmSync(dir, { recursive: true, force: true }); });
  process.env.CLAUDE_CONFIG_DIR = dir; process.env.TZ = "America/Los_Angeles"; // a non-UTC host, as CI's UTC runner is not
  mkdirSync(join(dir, "sessions"));
  const at = new Date(Date.UTC(2026, 11, 26, 5, 3, 22));
  writeFileSync(join(dir, "sessions/777.json"), JSON.stringify({ pid: 777, sessionId: "ddc09244", procStart: "Sat Dec 26 05:03:22 2026" }));
  const local = `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getDay()]} Dec ${String(at.getDate()).padStart(2)} ${[at.getHours(), at.getMinutes(), at.getSeconds()].map(v => String(v).padStart(2, "0")).join(":")} ${at.getFullYear()}`;
  assert.equal(claudeSessionId(777, local), "ddc09244");
  assert.equal(claudeSessionId(777, "ps-utc:Sat Dec 26 05:03:23 2026"), null, "another birth names nothing");
  assert.equal(claudeSessionId(777, null), null, "an unknown birth proves nothing");
});
