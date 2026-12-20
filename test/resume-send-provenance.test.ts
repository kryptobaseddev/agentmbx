// T914: after Claude resumes a conversation (/resume rewrites ~/.claude/sessions/<pid>.json while the process lives on),
// every MCP server that whoami reports as holding or co-using the identity can still mbx_send and mbx_reply.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope } from "../src/envelope.ts";
import { IdentityLeases } from "../src/identity-leases.ts";

// The test process plays Claude: its MCP servers are its children, so their provider pid is process.pid.
function claude(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t914-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-t914-home-"));
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients.reverse()) await c.close().catch(() => {});
    node.close(); for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const sessions = join(fakeHome, ".claude/sessions"); mkdirSync(sessions, { recursive: true });
  const write = (sid: string) => writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid }));
  const env: Record<string, string> = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, ".config"), XDG_DATA_HOME: join(fakeHome, ".local/share"),
    MBX_HOME: home, MBX_CLI: "claude", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1", MBX_SESSION_SOCKET: "0" } as Record<string, string>;
  for (const k of Object.keys(env)) if (k.startsWith("MBX_MCP_") || ["MBX_AGENT", "MBX_ROLE", "MBX_CHANNEL", "CLAUDE_CODE_MESSAGING_SOCKET"].includes(k)) delete env[k];
  const connect = async () => {
    const c = new Client({ name: "t914", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
    clients.push(c);
    return c;
  };
  const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
  return { node, write, connect, call };
}
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content ?? []).map(c => c.text).join("\n");
const who = (r: unknown) => (r as { structuredContent: { agent: string | null; co_use?: string } }).structuredContent;

test("a co-using server keeps sending and replying after Claude resumes the conversation under a new id (T914)", async t => {
  const { node, write, connect, call } = claude(t);
  write("conversation-before-resume");
  const holder = await connect();
  assert.notEqual((await call(holder, "mbx_identity", { action: "register", name: "t914-lead", role: "lead" })).isError, true);
  const sibling = await connect(); // a reattached server of the same Claude process co-uses the live holder's lease
  assert.match(String(who(await call(sibling, "mbx_whoami")).co_use), /co-using/);
  node.registerAgent("peer", { role: "peer" });

  write("conversation-after-resume"); // /resume: the same Claude process now names the resumed conversation
  assert.equal(who(await call(holder, "mbx_whoami")).agent, "t914-lead");
  assert.equal(node.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='t914-lead'").get()!.session_id, "conversation-after-resume");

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
