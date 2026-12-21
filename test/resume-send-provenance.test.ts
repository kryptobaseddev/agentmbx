// T914: after Claude resumes a conversation (/resume rewrites ~/.claude/sessions/<pid>.json while the process lives on),
// every MCP server that whoami reports as holding or co-using the identity can still mbx_send and mbx_reply.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope } from "../src/envelope.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";

type Mode = "holder" | "sibling" | "both";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The test process plays Claude: its MCP servers are its children, so their provider pid is process.pid.
// T930: with a `mode`, the chosen servers (the holder is the first connected, the sibling the second) may hand over to
// the daemon relay that move() starts; the others opt out with MBX_MCP_HANDOVER=0.
function claude(t: TestContext, mode?: Mode) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t914-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-t914-home-"));
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  const launcher = join(fakeHome, ".local/share/agentmbx/bin/agentmbx");
  mkdirSync(join(launcher, ".."), { recursive: true });
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  let relay: ReturnType<typeof startMcpRelay> | undefined;
  const move = async () => {
    relay = startMcpRelay(node);
    const size = mode === "both" ? 2 : 1;
    for (let n = 0; n < 300 && relay.sessions.size < size; n++) await sleep(50);
    assert.equal(relay.sessions.size, size, "handover count");
  };
  t.after(async () => {
    for (const c of clients.reverse()) await c.close().catch(() => {});
    relay?.stop(); node.close(); for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const sessions = join(fakeHome, ".claude/sessions"); mkdirSync(sessions, { recursive: true });
  const write = (sid: string) => writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid }));
  const env: Record<string, string> = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, ".config"), XDG_DATA_HOME: join(fakeHome, ".local/share"),
    MBX_HOME: home, MBX_CLI: "claude", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1", MBX_SESSION_SOCKET: "0" } as Record<string, string>;
  for (const k of Object.keys(env)) if (k.startsWith("MBX_MCP_") || ["MBX_AGENT", "MBX_ROLE", "MBX_CHANNEL", "CLAUDE_CODE_MESSAGING_SOCKET"].includes(k)) delete env[k];
  const connect = async (entry = resolve("bin/agentmbx.js")) => {
    const c = new Client({ name: "t914", version: "1" });
    const moves = mode === "both" || (clients.length === 0 ? mode === "holder" : mode === "sibling");
    const own = mode ? { ...env, MBX_MCP_RELAY: "1", MBX_MCP_HANDOVER_CHECK_MS: "1000", MBX_MCP_HANDOVER: moves ? "1" : "0" } : env;
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "mcp"], env: own }));
    clients.push(c);
    return c;
  };
  const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
  return { node, write, connect, call, move, fakeHome };
}
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map(c => c.text).join("\n");
const who = (r: unknown) => (r as { structuredContent: { agent: string | null; co_use?: string; connector_pid: number } }).structuredContent;

const leaseRow = (node: MbxNode) => node.store.db.prepare("SELECT token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,released_at FROM identity_leases WHERE name='t914-lead'").get();

test("T941: a sibling's first reply survives an in-place build reload of the live holder", async t => {
  // Reproduce the Orca holder + relayed plugin on macOS. Other hosts use two stdio clients.
  const relay = process.platform === "darwin";
  const { node, write, connect, call, move, fakeHome } = claude(t, relay ? "sibling" : undefined);
  write("same-conversation");
  const install = join(fakeHome, "install");
  mkdirSync(install);
  for (const file of ["bin", "src", "package.json"]) cpSync(resolve(file), join(install, file), { recursive: true });
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");
  const holder = await connect(join(install, "bin/agentmbx.js"));
  assert.notEqual((await call(holder, "mbx_identity", { action: "register", name: "t914-lead", role: "lead" })).isError, true);
  const sibling = await connect();
  if (relay) await move();
  assert.match(String(who(await call(sibling, "mbx_whoami")).co_use), /co-using/);
  node.registerAgent("peer", { role: "peer" });
  const mail = node.send({ from: "peer", to: ["t914-lead"], subject: "q", body: "first reply" }).envelope.id;
  const before = leaseRow(node)!;
  appendFileSync(join(install, "src/cli.ts"), "\n// new build\n");
  assert.match(textOf(await call(holder, "mbx_whoami")), /switching/);
  const owner = who(await call(holder, "mbx_whoami"));
  assert.equal(owner.agent, "t914-lead");
  const after = leaseRow(node)!;
  assert.equal(owner.connector_pid, after.holder_pid);
  assert.equal(after.holder_pid, before.holder_pid);
  assert.equal(after.holder_start, before.holder_start);
  assert.notEqual(after.token, before.token);
  // No sibling whoami or retry in between. The first non-identity operation must work.
  const reply = await call(sibling, "mbx_reply", { id: mail, body: "once" });
  assert.notEqual(reply.isError, true, textOf(reply));
  assert.equal(node.store.db.prepare("SELECT count(*) n FROM messages WHERE from_addr='t914-lead@alpha'").get()!.n, 1);
  const coUser = who(await call(sibling, "mbx_whoami"));
  assert.match(String(coUser.co_use), /co-using/);
  assert.ok(coUser.connector_pid > 0 && coUser.connector_pid !== after.holder_pid);
  assert.deepEqual(leaseRow(node), after);
});

// macOS only, like mcp-relay-daemon.test.ts: the relay's peer check reads lsof's macOS unix-socket output.
for (const mode of [undefined, "holder", "sibling", "both"] as const)
test(`a co-using server keeps sending and replying after Claude resumes the conversation under a new id (T914)${mode ? `, ${mode} moved to the relay (T930)` : ""}`,
  { skip: mode !== undefined && process.platform !== "darwin" }, async t => {
  const { node, write, connect, call, move } = claude(t, mode);
  write("conversation-before-resume");
  const holder = await connect();
  assert.notEqual((await call(holder, "mbx_identity", { action: "register", name: "t914-lead", role: "lead" })).isError, true);
  const sibling = await connect(); // a reattached server of the same Claude process co-uses the live holder's lease
  assert.match(String(who(await call(sibling, "mbx_whoami")).co_use), /co-using/);
  node.registerAgent("peer", { role: "peer" });

  write("conversation-after-resume"); // /resume: the same Claude process now names the resumed conversation
  assert.equal(who(await call(holder, "mbx_whoami")).agent, "t914-lead");
  assert.equal(node.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='t914-lead'").get()!.session_id, "conversation-after-resume");

  if (mode) {
    const lease = leaseRow(node);
    await move();
    // Handshake, not a settle: the holder answers through its new server first, then the sibling is asked.
    assert.equal(who(await call(holder, "mbx_whoami")).agent, "t914-lead", "holder remains identified");
    const sib = who(await call(sibling, "mbx_whoami"));
    assert.equal(sib.agent, "t914-lead", `sibling stays identified: ${JSON.stringify(sib)}`); assert.match(String(sib.co_use), /co-using/);
    assert.deepEqual(leaseRow(node), lease, "the handover leaves the lease row exactly as it was");
  }
  const me = who(await call(sibling, "mbx_whoami"));
  assert.equal(me.agent, "t914-lead"); assert.match(String(me.co_use), /co-using/);
  const mail = node.send({ from: "peer", to: ["t914-lead"], subject: "question", body: "please answer" }).envelope.id;
  const reply = await call(sibling, "mbx_reply", { id: mail, body: "answered after resume" });
  assert.notEqual(reply.isError, true, textOf(reply));
  const send = await call(sibling, "mbx_send", { to: ["peer"], subject: "status", body: "sent after resume", kind: "status" });
  assert.notEqual(send.isError, true, textOf(send));
  const holderSend = await call(holder, "mbx_send", { to: ["peer"], subject: "status", body: "holder after resume", kind: "status" });
  assert.notEqual(holderSend.isError, true, textOf(holderSend));
  assert.equal(node.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE from_addr='t914-lead@alpha'").get()!.n, 3);

  // The boundary holds: inside the held lease, a conversation that is not the lease's (the pre-resume id, or any other
  // conversation) still cannot scope a send as this identity.
  const token = (node.store.db.prepare("SELECT token FROM identity_leases WHERE name='t914-lead'").get() as { token: string }).token;
  for (const session_id of ["conversation-before-resume", "another-conversation"])
    assert.throws(() => new IdentityLeases(node.store).withHeld("t914-lead", token, () => node.prepareSendProvenance(
      buildEnvelope({ from: "t914-lead@alpha", to: ["peer"], subject: "s", body: "b", kind: "status" }), "t914-lead", { cli: "claude", session_id })),
    /send provenance conversation does not match the held identity/, session_id);
});
