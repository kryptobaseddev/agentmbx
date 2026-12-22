// T967: an Antigravity conversation whose tool list has no mbx tools reaches its mailbox from its shell. This test process plays
// the agy process: the MCP server, the hooks and the CLI calls are its children, as they are agy's (a shell, never a real agy).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { listIdentityControls, pendingAgyAdoptions, publishIdentityControl, requestAgyAdoption } from "../src/identity-control.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";
import { agyMcpRestarts, sessionReadiness } from "../src/doctor.ts";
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

  // A shell cannot speak for another conversation's id; a new name needs a role.
  assert.notEqual(shell(["identity", "claim", "lab", "--role", "builder", "--cli", "agy", "--session", OTHER]).status, 0);
  const claim = shell(["identity", "claim", "lab", "--role", "builder", "--cli", "agy", "--session", CONV, "--json"]);
  assert.equal(claim.status, 0, claim.stderr + claim.stdout);
  assert.equal(JSON.parse(claim.stdout).status, "completed");
  const control = (sid: string) => listIdentityControls(n.store).find(d => d.cli === "agy" && d.session_id === sid)!;
  assert.equal(control(CONV).lease_session_id, CONV, "the conversation has its own State and lease, not the transport's");

  // The agy-shaped hook payload now binds the conversation.
  assert.equal(hook("prompt", CONV).status, 0);
  const row = n.store.db.prepare("SELECT agent FROM sessions WHERE cli='agy' AND session_id=?").get(CONV) as { agent: string } | undefined;
  assert.equal(row?.agent, "lab");
  assert.doesNotMatch(sessionReadiness(n, "agy").label, /no mailbox session bindings/);

  // Conversation B of the same agy process: lab is A's, so B gets its own State and must claim its own name.
  const b = (args: string[]) => shell(args, OTHER);
  assert.notEqual(b(["identity", "claim", "lab", "--cli", "agy", "--session", OTHER]).status, 0, "B cannot claim A's held name");
  assert.equal(control(OTHER).agent, "", "B's failed claim leaves B unbound, not aliased to lab");
  assert.notEqual(control(OTHER).control_key, control(CONV).control_key);
  assert.equal(hook("prompt", OTHER).status, 0);
  assert.equal((n.store.db.prepare("SELECT agent FROM sessions WHERE cli='agy' AND session_id=?").get(OTHER) as { agent: string } | undefined)?.agent, undefined);
  const claimB = b(["identity", "claim", "lab2", "--role", "builder", "--cli", "agy", "--session", OTHER, "--json"]);
  assert.equal(claimB.status, 0, claimB.stderr + claimB.stdout);

  const id = sendLeased(n, { from: "sender", to: ["lab"], subject: "hello", body: "ping", kind: "request" }).envelope.id;
  const idB = sendLeased(n, { from: "sender", to: ["lab2"], subject: "hi b", body: "pong-b", kind: "request" }).envelope.id;
  // Isolation, both ways: neither conversation reads, acks or releases the other's identity.
  for (const [who, as, theirs] of [[OTHER, "lab", id], [CONV, "lab2", idB]] as const) {
    assert.notEqual(shell(["read", theirs, "--as", as, "--cli", "agy", "--session", who], who).status, 0, `${who} cannot read ${as}`);
    assert.notEqual(shell(["read", theirs, "--as", as], who).status, 0, `${who} cannot read ${as} by environment`);
    assert.notEqual(shell(["ack", theirs, "--as", as, "--cli", "agy", "--session", who], who).status, 0, `${who} cannot ack ${as}`);
  }
  assert.equal(n.unreadCount("lab"), 1); assert.equal(n.unreadCount("lab2"), 1);

  const inbox = shell(["inbox", "--as", "lab", "--cli", "agy", "--session", CONV, "--json"]);
  assert.equal(inbox.status, 0, inbox.stderr);
  assert.deepEqual(JSON.parse(inbox.stdout).map((m: { id: string }) => m.id), [id]);
  const read = shell(["read", id, "--as", "lab"]); // the conversation's own environment selects it
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /ping/);
  const reply = shell(["send", "--as", "lab", "--to", "sender", "--reply-to", id, "-m", "pong", "--cli", "agy", "--session", CONV]);
  assert.equal(reply.status, 0, reply.stderr);
  const ack = shell(["ack", id, "--as", "lab", "--cli", "agy", "--session", CONV]);
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(n.unreadCount("lab"), 0);

  const held = (name: string) => n.store.db.prepare("SELECT released_at FROM identity_leases WHERE name=?").get(name) as { released_at: number | null };
  const releaseB = b(["identity", "release", "--cli", "agy", "--session", OTHER, "--json"]);
  assert.equal(releaseB.status, 0, releaseB.stderr + releaseB.stdout);
  assert.notEqual(held("lab2").released_at, null, "B released its own identity");
  assert.equal(held("lab").released_at, null, "A's identity survives B's release");
  assert.notEqual(shell(["identity", "release", "--cli", "agy", "--session", CONV], OTHER).status, 0, "B cannot release A");
  assert.equal(held("lab").released_at, null);
});

test("T967: doctor names an agy MCP instance born after its agy process, with the reconnect step", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-agy-restart-"));
  const n = new MbxNode(home, { host: "alpha" });
  await new Promise(r => setTimeout(r, 1100)); // a birth second later than this process's
  const mcp = spawn("/bin/sleep", ["30"]);
  t.after(() => { mcp.kill(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (let i = 0; i < 50 && !inspectLeaseProcess(mcp.pid!).start; i++) await new Promise(r => setTimeout(r, 20));
  const me = inspectLeaseProcess(process.pid).start!, born = inspectLeaseProcess(mcp.pid!).start!;
  publishIdentityControl(n.store, { v: 1, cli: "agy", session_id: `mcp-${mcp.pid}`, lease_session_id: `mcp-${mcp.pid}`, control_key: "aaaa-bbbb-cccc-dddd",
    mcp_pid: mcp.pid!, mcp_start: born, parent_pid: process.pid, parent_start: me, agent: "", generation: null });
  assert.deepEqual(agyMcpRestarts(n), [], "an instance started with agy (within the grace) is not a restart");
  const [check] = agyMcpRestarts(n, 0);
  assert.equal(check?.level, "warn");
  assert.match(check!.label, new RegExp(`agy pid ${process.pid}: its mbx MCP instance \\(pid ${mcp.pid}\\) restarted`));
  assert.match(check!.fix!, /agy --conversation <id>/);
  assert.match(check!.fix!, /identity claim <name> --cli agy --session "\$ANTIGRAVITY_CONVERSATION_ID"/);
});

test("T967: stale adoption rows of dead transports never hide a live request", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-agy-adopt-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const sid = (i: number) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
  for (let i = 0; i < 25; i++) requestAgyAdoption(n.store, { v: 1, session_id: sid(i), control_key: `dead-${i}`, requester_pid: 2, requester_start: "x", expires_at: Date.now() - 1 });
  for (let i = 25; i < 50; i++) requestAgyAdoption(n.store, { v: 1, session_id: sid(i), control_key: "other-live", requester_pid: 2, requester_start: "x", expires_at: Date.now() + 60_000 });
  requestAgyAdoption(n.store, { v: 1, session_id: CONV, control_key: "mine", requester_pid: 2, requester_start: "x", expires_at: Date.now() + 60_000 });
  assert.deepEqual(pendingAgyAdoptions(n.store, "mine").map(a => a.session_id), [CONV]);
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM kv WHERE k GLOB 'agy-adopt:*'").get()!.n, 26, "the expired rows are swept");
});
