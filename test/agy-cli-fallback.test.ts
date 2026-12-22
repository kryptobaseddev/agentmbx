// T967: an Antigravity conversation whose tool list has no mbx tools reaches its mailbox from its shell. This test process plays
// the agy process: the MCP server, the hooks and the CLI calls are its children, as they are agy's (a shell, never a real agy).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { listIdentityControls } from "../src/identity-control.ts";
import { sessionReadiness } from "../src/doctor.ts";
import { AGY_CLI_FALLBACK } from "../src/agy-hook.ts";
import { sendLeased } from "./helpers/leased-send.ts";

const bin = resolve("bin/agentmbx.js");
const CONV = "2523428c-c095-4b50-be53-01962c4a71ba", OTHER = "44444444-4444-4444-8444-444444444444";

test("T967: an agy conversation with no mbx tools claims, binds through its hooks, reads, replies and acks from its shell", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-agy-cli-"));
  const n = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "agy", version: "test" });
  t.after(async () => { await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, MBX_HOME: home, MBX_CLI: "agy", MBX_AGENT: "", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  // The MCP instance is up, but this conversation never calls it (agy kept the conversation's old tool list).
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
  for (let i = 0; i < 100 && !listIdentityControls(n.store).some(d => d.cli === "agy"); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(listIdentityControls(n.store).filter(d => d.cli === "agy").length, 1, "the transport publishes its own unbound control");
  const shell = (args: string[], conv: string | null = CONV, input?: string) => spawnSync(process.execPath, [bin, ...args],
    { encoding: "utf8", timeout: 20_000, input, env: { ...env, ...(conv ? { ANTIGRAVITY_CONVERSATION_ID: conv } : {}) } });
  const hook = (event: string, conv: string) => shell(["hook", event, "--cli", "agy"], null, JSON.stringify({ conversationId: conv, workspacePaths: [process.cwd()] }));

  // Root cause: the hook has no control for the conversation to bind, so it says how to reach the mailbox from the shell, once.
  const first = hook("prompt", CONV);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(first.stdout).injectSteps[0].ephemeralMessage.includes(AGY_CLI_FALLBACK));
  assert.equal(hook("prompt", CONV).stdout, "", "the guidance is given once per conversation");
  assert.equal(sessionReadiness(n, "agy").label, "agy: no mailbox session bindings; receipt not tested");

  // A shell naming another conversation cannot publish it onto this transport; a new name needs a role.
  assert.notEqual(shell(["identity", "claim", "lab", "--role", "builder", "--cli", "agy", "--session", OTHER]).status, 0);
  const claim = shell(["identity", "claim", "lab", "--role", "builder", "--cli", "agy", "--session", CONV, "--json"]);
  assert.equal(claim.status, 0, claim.stderr + claim.stdout);
  assert.equal(JSON.parse(claim.stdout).status, "completed");

  // The agy-shaped hook payload now binds the conversation.
  assert.equal(hook("prompt", CONV).status, 0);
  const row = n.store.db.prepare("SELECT agent FROM sessions WHERE cli='agy' AND session_id=?").get(CONV) as { agent: string } | undefined;
  assert.equal(row?.agent, "lab");
  assert.doesNotMatch(sessionReadiness(n, "agy").label, /no mailbox session bindings/);

  const id = sendLeased(n, { from: "sender", to: ["lab"], subject: "hello", body: "ping", kind: "request" }).envelope.id;
  const inbox = shell(["inbox", "--as", "lab", "--cli", "agy", "--session", CONV, "--json"]);
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.deepEqual(JSON.parse(inbox.stdout).map((m: { id: string }) => m.id), [id]);
  const read = shell(["read", id, "--as", "lab"]); // the conversation's own environment selects it
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /ping/);
  assert.notEqual(shell(["read", id, "--as", "lab"], OTHER).status, 0, "another conversation of the same agy process is refused");
  const reply = shell(["send", "--as", "lab", "--to", "sender", "--reply-to", id, "-m", "pong", "--cli", "agy", "--session", CONV]);
  assert.equal(reply.status, 0, reply.stderr);
  const ack = shell(["ack", id, "--as", "lab", "--cli", "agy", "--session", CONV]);
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(n.unreadCount("lab"), 0);
});
