// T204 (v0.5.2 R1/R4): a mailbox name exists only because someone chose it. A session resumes the identity its own
// provider session held before, or stays unbound until it claims one from its project's list or registers one; nothing
// ever invents a name. Reproduces the 2026-10-01 reboot: many sessions of one folder resuming at the same instant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { registerIdentity } from "../src/registry.ts";
import { identityAvailability, SHARED_IDLE_MS } from "../src/identity-availability.ts";
import type { IdentityLease } from "../src/identity-leases.ts";

const BIN = resolve("bin/agentmbx.js");
/** A stand-in provider process: writes its Claude session file (HOME/.claude/sessions/<pid>.json), then runs the mbx server. */
const PROVIDER = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const path = require("node:path");
const dir = path.join(process.env.HOME, ".claude/sessions"); fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ sessionId: process.env.TEST_SESSION_ID }));
const c = spawn(process.execPath, [process.env.TEST_BIN, "mcp"], { stdio: "inherit", env: process.env });
c.on("exit", (code) => process.exit(code ?? 0)); process.on("SIGTERM", () => c.kill("SIGTERM"));`;

function fixture(t: { after: (fn: () => unknown) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-chosen-")), user = mkdtempSync(join(tmpdir(), "mbx-chosen-home-"));
  const project = join(mkdtempSync(join(tmpdir(), "mbx-chosen-work-")), "orbit");
  mkdirSync(project);
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => { for (const c of clients) await c.close().catch(() => {}); node.close(); for (const d of [home, user]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const connect = async (session: string, extra: Record<string, string> = {}) => {
    const c = new Client({ name: session, version: "test" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", PROVIDER], cwd: project,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, HOME: user, MBX_CLI: "claude", MBX_AGENT: "", MBX_NO_DESKTOP: "1",
        CLAUDE_CODE_MESSAGING_SOCKET: "", TEST_SESSION_ID: session, TEST_BIN: BIN, ...extra } as Record<string, string> }));
    clients.push(c);
    return c;
  };
  return { home, node, project: realpathSync(project), connect };
}
const json = (r: unknown) => (r as { structuredContent?: Record<string, unknown> }).structuredContent ?? JSON.parse((r as { content: { text: string }[] }).content[0].text);
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map(c => c.text).join("\n");

test("a fresh session is unbound until it registers a chosen name and role; mailbox tools say exactly what to do", async (t) => {
  const { node, project, connect } = fixture(t);
  const c = await connect("sess-a");
  const whoResult = await c.callTool({ name: "mbx_whoami", arguments: {} });
  const who = json(whoResult);
  assert.equal(who.agent, null);
  assert.equal(who.unbound, true);
  assert.equal(node.store.db.prepare("SELECT COUNT(*) n FROM identity_leases").get()!.n, 0, "no name was invented");
  // T464: the startup guide ("mbx_whoami, then mbx_inbox") sends every fresh session here, so an unbound inbox is a result with the next step
  // (a thrown error aborts a whole Code Mode script); every other mailbox tool still refuses with the same guidance.
  const inbox = await c.callTool({ name: "mbx_inbox", arguments: {} });
  assert.notEqual(inbox.isError, true, textOf(inbox));
  const empty = json(inbox);
  assert.deepEqual([empty.agent, empty.unbound, empty.messages, empty.pending], [null, true, [], null]);
  // T1026: the step is said once, in the text; next only points there.
  assert.equal(empty.next, "see text");
  assert.match(textOf(inbox), /^No inbox yet: This session has no mailbox identity yet\..*No mailboxes for this directory.*\"action\":\"claim\".*\"action\":\"register\"/s);
  assert.equal(textOf(inbox), `No inbox yet: ${textOf(whoResult)}`, "the same next step mbx_whoami gives");
  for (const [name, args] of [["mbx_read", { ids: ["000000"] }], ["mbx_ack", { ids: ["000000"] }], ["mbx_send", { to: ["x"], subject: "s", body: "b" }], ["mbx_replay", {}]] as const) {
    const refused = await c.callTool({ name, arguments: args });
    assert.equal(refused.isError, true, `${name} still needs an identity`);
    assert.match(textOf(refused), /no mailbox identity yet.*No mailboxes for this directory/s, name);
  }

  const noRole = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead" } });
  assert.equal(noRole.isError, true);
  assert.match(textOf(noRole), /role/);
  const unreadable = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-mcp-0123456789abcdef", role: "lead" } });
  assert.equal(unreadable.isError, true, "an auto-generated-looking name is refused");

  const reg = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead", description: "runs the orbit project" } });
  assert.notEqual(reg.isError, true, textOf(reg));
  const me = json(await c.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.deepEqual([me.agent, me.role, me.registered, me.project], ["orbit-lead", "lead", true, project]);
  assert.deepEqual({ ...node.store.db.prepare("SELECT name,role,description FROM identities").get() }, { name: "orbit-lead", role: "lead", description: "runs the orbit project" });
  assert.equal(node.store.db.prepare("SELECT project FROM identity_projects WHERE name='orbit-lead'").get()!.project, project);
  assert.notEqual((await c.callTool({ name: "mbx_inbox", arguments: {} })).isError, true, "mailbox tools work once bound");
});

test("T492 a new name cannot be the project folder or a harness suffix; an existing mailbox stays claimable", async (t) => {
  const { node, connect } = fixture(t);
  node.registerAgent("agentmbx-grok", { role: "builder" });
  registerIdentity(node.store, { name: "agentmbx-grok", role: "builder", by: "test" });
  node.send({ from: "boss", to: ["agentmbx-grok"], subject: "s", body: "kept" });
  const c = await connect("sess-reserve");
  const bare = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit", role: "lead" } });
  assert.equal(bare.isError, true);
  assert.match(textOf(bare), /orbit is reserved/);
  const suffixed = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-claude", role: "lead" } });
  assert.equal(suffixed.isError, true);
  assert.match(textOf(suffixed), /orbit-claude is reserved/);
  const created = await c.callTool({ name: "mbx_identity", arguments: { action: "claim", name: "orbit-codex", role: "lead" } });
  assert.equal(created.isError, true, "a claim does not create a harness-suffixed name");
  const claimed = await c.callTool({ name: "mbx_identity", arguments: { action: "claim", name: "agentmbx-grok" } });
  assert.notEqual(claimed.isError, true, textOf(claimed));
  const who = json(await c.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.equal(who.agent, "agentmbx-grok");
  assert.equal(who.role, "builder");
  assert.equal(who.unread, 1);
});

test("T492 the same persona claimed from claude and then codex keeps its mail and its role", async (t) => {
  const { node, connect } = fixture(t);
  const claude = await connect("sess-claude", { MBX_CLI: "claude" });
  const reg = await claude.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead" } });
  assert.notEqual(reg.isError, true, textOf(reg));
  node.send({ from: "boss", to: ["orbit-lead"], subject: "s", body: "kept" });
  const released = await claude.callTool({ name: "mbx_identity", arguments: { action: "release" } });
  assert.notEqual(released.isError, true, textOf(released));
  const codex = await connect("sess-codex", { MBX_CLI: "codex" });
  // T1150: a fresh harness may pass the lead's name to whoami while trying to inspect its binding.
  const previous = () => node.store.db.prepare("SELECT token,session_id,released_at FROM identity_leases WHERE name='orbit-lead'").get();
  const before = previous();
  assert.ok(before);
  node.registerAgent("legacy-reader", { role: "reader" });
  node.store.set("retired:old-reader", "{}");
  for (const name of ["orbit-lead", "legacy-reader", "orbit-12345", "old-reader"]) {
    const probe = await codex.callTool({ name: "mbx_whoami", arguments: { name, role: "builder" } });
    assert.equal(probe.isError, true, name);
    if (name === "orbit-lead") assert.match(textOf(probe), /mbx_identity .*claim/);
    assert.equal(json(await codex.callTool({ name: "mbx_whoami", arguments: {} })).agent, null);
  }
  assert.deepEqual(previous(), before);
  const claimed = await codex.callTool({ name: "mbx_identity", arguments: { action: "claim", name: "orbit-lead" } });
  assert.notEqual(claimed.isError, true, textOf(claimed));
  const who = json(await codex.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.equal(who.agent, "orbit-lead");
  assert.equal(who.role, "lead");
  assert.equal(who.cli, "codex");
  assert.equal(who.unread, 1);
});

test("T492 a whoami rename cannot land on the project folder or a harness suffix", async (t) => {
  const { connect } = fixture(t);
  const c = await connect("sess-rename");
  const reg = await c.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead" } });
  assert.notEqual(reg.isError, true, textOf(reg));
  const folder = await c.callTool({ name: "mbx_whoami", arguments: { name: "orbit" } });
  assert.equal(folder.isError, true);
  assert.match(textOf(folder), /orbit is reserved/);
  const harness = await c.callTool({ name: "mbx_whoami", arguments: { name: "orbit-claude" } });
  assert.equal(harness.isError, true);
  assert.match(textOf(harness), /orbit-claude is reserved/);
  assert.equal(json(await c.callTool({ name: "mbx_whoami", arguments: {} })).agent, "orbit-lead", "a refused rename leaves the persona in place");
  const ok = await c.callTool({ name: "mbx_whoami", arguments: { name: "orbit-reviewer" } });
  assert.notEqual(ok.isError, true, textOf(ok));
  assert.equal(json(ok).agent, "orbit-reviewer");
});

test("a resumed session gets its own identity back; another session in the folder never takes it", async (t) => {
  const { node, connect } = fixture(t);
  const a = await connect("sess-a");
  await a.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead" } });
  const b = await connect("sess-b");
  assert.equal(json(await b.callTool({ name: "mbx_whoami", arguments: {} })).agent, null, "a second session stays unbound");
  const listed = json(await b.callTool({ name: "mbx_identity", arguments: { action: "list" } })) as { identities: { name: string; role: string; state: string; claimable: boolean; reason: string }[] };
  const lead = listed.identities.find(i => i.name === "orbit-lead")!;
  assert.deepEqual([lead.role, lead.state, lead.claimable], ["lead", "held", false]);
  const steal = await b.callTool({ name: "mbx_identity", arguments: { action: "claim", name: "orbit-lead" } });
  assert.equal(steal.isError, true);
  assert.match(textOf(steal), /held by live claude session sess-a/, "the claim refuses for the reason the list showed");

  await a.close();
  const a2 = await connect("sess-a");
  assert.equal(json(await a2.callTool({ name: "mbx_whoami", arguments: {} })).agent, "orbit-lead", "the resumed session is orbit-lead again");
  assert.equal(node.store.get("name:claude:sess-b"), undefined, "the unbound session remembers nothing");
});

test("reboot: 20 sessions of one folder start at once; remembered ones resume theirs, the rest stay unbound, nobody squats", async (t) => {
  const { node, connect } = fixture(t);
  // Before the reboot five sessions held chosen names; their holders are gone (dead pids).
  for (let i = 0; i < 5; i++) {
    registerIdentity(node.store, { name: `orbit-agent-${i}`, role: `role-${i}` });
    node.keepName("claude", `sess-${i}`, `orbit-agent-${i}`);
    node.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)`).run(`orbit-agent-${i}`, `old-${i}`, 2 ** 22 + 100 + i, "ps-utc:Thu Jan 1 00:00:00 2026", "0000-0000-0000-0000", "claude", `sess-${i}`, Date.now(), Date.now(), 1_800_000);
  }
  // The idle sessions start first, as in the incident, then everyone else in the same instant.
  const clients = await Promise.all(Array.from({ length: 20 }, (_, i) => connect(`sess-${(i + 5) % 20}`)));
  const whoami = async (c: Client) => (json(await c.callTool({ name: "mbx_whoami", arguments: {} })) as { agent: string | null }).agent;
  // T434: on a loaded machine the first claim can refuse once on incomplete process evidence
  // (IDENTITY_LEASE_CONFIG, "claim needs a valid identity…" — the server's own birth time starved
  // by 40 concurrent boots). The session keeps the name pending and resumes on a later call
  // (retryResume runs on every identity tool call), so poll the remembered sessions until each
  // converges instead of single-shot whoami. The assertions stay exactly as strict.
  const deadline = Date.now() + 60_000;
  for (let i = 0; i < 5; i++) {
    const c = clients[(i + 15) % 20]; // clients[k] is sess-((k + 5) % 20)
    let agent: string | null = null;
    while (Date.now() < deadline) {
      agent = await whoami(c);
      if (agent) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(agent, `orbit-agent-${i}`, `sess-${i} resumed its own identity`);
  }
  const names = await Promise.all(clients.map(whoami));
  const bySession = new Map(clients.map((_, i) => [`sess-${(i + 5) % 20}`, names[i]]));
  for (let i = 5; i < 20; i++) assert.equal(bySession.get(`sess-${i}`), null, `sess-${i} stayed unbound`);
  const held = node.store.db.prepare("SELECT name FROM identity_leases WHERE released_at IS NULL ORDER BY name").all().map(r => r.name);
  assert.deepEqual(held, [0, 1, 2, 3, 4].map(i => `orbit-agent-${i}`), "no other identity exists");
});

// T1075: the older conversation is not the one the binding records, so it never takes the seat when the holder merely ends (a
// crash or retire keeps the holder's binding); only an explicit release, which deletes that binding, frees it for anyone.
test("a remembered identity held by another live session leaves this one unbound and pending; it resumes once the holder releases it", async (t) => {
  const { node, connect } = fixture(t);
  const a = await connect("sess-a");
  await a.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead" } });
  node.keepName("claude", "sess-b", "orbit-lead"); // e.g. an older conversation of the same agent
  const b = await connect("sess-b");
  const who = json(await b.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.deepEqual([who.agent, who.pending], [null, "orbit-lead"]);
  const waiting = await b.callTool({ name: "mbx_inbox", arguments: {} });
  assert.notEqual(waiting.isError, true, "T464: a session waiting on a held identity is still starting up");
  assert.deepEqual([json(waiting).agent, json(waiting).unbound, json(waiting).messages, json(waiting).pending], [null, true, [], "orbit-lead"]);
  assert.match(textOf(waiting), /MAILBOX_HELD_BY_RESUMED_CONVERSATION: orbit-lead follows its recorded conversation \(claude session sess-a\)/);
  assert.equal(node.store.get("name:claude:sess-b"), "orbit-lead", "a failed resume never overwrites the remembered name");
  assert.equal(node.store.db.prepare("SELECT COUNT(*) n FROM identity_leases").get()!.n, 1, "and never mints a substitute");
  assert.notEqual((await a.callTool({ name: "mbx_identity", arguments: { action: "release" } })).isError, true);
  assert.equal(json(await b.callTool({ name: "mbx_whoami", arguments: {} })).agent, "orbit-lead", "the pending identity resumes once its holder released it");
});

test("list and claim agree: a quiet conversation of a shared process can be claimed; the old conversation learns it lost the lease", async (t) => {
  const { node, connect } = fixture(t);
  const c = await connect("transport", { MBX_CLI: "opencode" });
  const call = (sid: string, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args, _meta: { sessionID: sid } } as never);
  assert.notEqual((await call("ses_A", "mbx_identity", { action: "register", name: "orbit-dev", role: "dev" })).isError, true);
  const list = async () => (json(await call("ses_B", "mbx_identity", { action: "list" })) as { identities: { name: string; state: string; claimable: boolean }[] }).identities.find(i => i.name === "orbit-dev")!;
  assert.deepEqual(await list().then(i => [i.state, i.claimable]), ["held", false]);
  assert.equal((await call("ses_B", "mbx_identity", { action: "claim", name: "orbit-dev" })).isError, true);
  node.store.set("lease-activity:orbit-dev", JSON.stringify({ at: Date.now() - SHARED_IDLE_MS - 1000, shared: true }));
  assert.deepEqual(await list().then(i => [i.state, i.claimable]), ["idle", true], "the list says claimable");
  const took = await call("ses_B", "mbx_identity", { action: "claim", name: "orbit-dev" });
  assert.notEqual(took.isError, true, textOf(took));
  const old = await call("ses_A", "mbx_inbox");
  assert.equal(old.isError, true);
  assert.match(textOf(old), /lost its identity lease for orbit-dev: opencode session ses_B claimed it/);
  assert.ok(node.store.db.prepare("SELECT 1 FROM audit WHERE event='identity.takeover' AND detail LIKE '%idle-conversation%'").get());
});

test("terminal Kimi resumes the identity its session held, from the session id its own hook reported", async (t) => {
  const { node, connect } = fixture(t);
  const { inspectLeaseProcess } = await import("../src/identity-leases.ts");
  const { recordSessionHint } = await import("../src/registry.ts");
  registerIdentity(node.store, { name: "orbit-kimi", role: "builder" });
  node.keepName("kimi", "kimi-session-7", "orbit-kimi");
  const c = await connect("unused", { MBX_CLI: "kimi" });
  assert.equal(json(await c.callTool({ name: "mbx_whoami", arguments: {} })).agent, null, "a provisional id alone resumes nothing");
  const server = node.store.db.prepare("SELECT v FROM kv WHERE k LIKE 'connector:%'").all().map(r => JSON.parse(r.v as string)).find(x => x.cli === "kimi");
  const provider = Number(/^\s*(\d+)/.exec((await import("node:child_process")).execFileSync("ps", ["-o", "ppid=", "-p", String(server.pid)], { encoding: "utf8" }))![1]);
  recordSessionHint(node.store, "kimi", provider, inspectLeaseProcess(provider).start, "kimi-session-7");
  assert.equal(json(await c.callTool({ name: "mbx_whoami", arguments: {} })).agent, "orbit-kimi");
});

test("identityAvailability: one answer for list and claim", () => {
  const now = Date.now();
  const lease = { name: "x", token: "t", holder_pid: 10, holder_start: "s", key_fp: "k", cli: "codex", session_id: "thread-1",
    claimed_at: now, heartbeat_at: now, idle_ttl: 1_800_000, released_at: null, release_reason: null } as IdentityLease;
  const live = { alive: true, start: "s" } as const;
  assert.equal(identityAvailability({ evidence: live, activity: null, now }).state, "free");
  assert.equal(identityAvailability({ lease: { ...lease, released_at: now, release_reason: "released" }, evidence: live, activity: null, now }).claimable, true);
  assert.equal(identityAvailability({ lease, evidence: { alive: false, start: null }, activity: null, now }).state, "offline");
  assert.deepEqual(Object.values(identityAvailability({ lease, evidence: { alive: null, start: null }, activity: null, now })).slice(0, 2), [false, "unknown"]);
  assert.equal(identityAvailability({ lease, evidence: live, activity: { at: now, shared: true }, now }).claimable, false);
  assert.equal(identityAvailability({ lease, evidence: live, activity: { at: now - SHARED_IDLE_MS, shared: true }, now }).takeover, "idle-conversation");
  assert.equal(identityAvailability({ lease, evidence: live, activity: { at: now - SHARED_IDLE_MS, shared: false }, now }).claimable, false, "a dedicated session is never idle-claimed");
  // T440: a different provider is takeover only when that provider is confirmed dead. A live one keeps the lease.
  assert.equal(identityAvailability({ lease, evidence: live, activity: null, now, caller: { cli: "codex", sessionId: "thread-1", providerPid: 10, holderProviderPid: 20, holderProviderAlive: false } }).takeover, "same-session");
  assert.equal(identityAvailability({ lease, evidence: live, activity: null, now, caller: { cli: "codex", sessionId: "thread-1", providerPid: 10, holderProviderPid: 20, holderProviderAlive: true } }).takeover, undefined);
  assert.equal(identityAvailability({ lease, evidence: live, activity: null, now, caller: { cli: "codex", sessionId: "thread-1", providerPid: 10, holderProviderPid: 20, holderProviderAlive: true } }).claimable, false);
  assert.equal(identityAvailability({ lease, evidence: live, activity: null, now, caller: { cli: "codex", sessionId: "thread-1", providerPid: 10, holderProviderPid: 10 } }).claimable, false);
  assert.equal(identityAvailability({ lease, evidence: live, activity: null, now, conflict: true }).state, "conflict");
});

test("a server ended with SIGTERM releases its identity instead of leaving a dead holder", async (t) => {
  const { node, connect } = fixture(t);
  const c = await connect("sess-term", { MBX_AGENT: "orbit-term", MBX_ROLE: "tester" });
  assert.equal(json(await c.callTool({ name: "mbx_whoami", arguments: {} })).agent, "orbit-term");
  const pid = (node.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='orbit-term'").get() as { holder_pid: number }).holder_pid;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(node.store.db.prepare("SELECT released_at FROM identity_leases WHERE name='orbit-term'").get() as { released_at: number | null }).released_at)
    await new Promise(r => setTimeout(r, 50));
  assert.equal((node.store.db.prepare("SELECT release_reason FROM identity_leases WHERE name='orbit-term'").get() as { release_reason: string }).release_reason, "released");
});
