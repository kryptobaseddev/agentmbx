// T977: an MCP-bound session reads its lead context with mbx_project view "context" (the CLI declines an MCP-held lease).
// The head gets its office threads; a non-head gets identity and the lead record only. Nothing is marked read.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, signData } from "../src/crypto.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";

const BIN = join(import.meta.dirname, "../bin/agentmbx.js");
const PASS = "test-only-passphrase";

type Ctx = { identity: { agent: string; is_head: boolean; seat: { head: { agent: string } | null } }; threads: { office: { unacked: number } | null }; cleo: { resume: { status: string } }; missing: string[] };

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mbx-lc-mcp-"));
  const home = join(root, "home"), user = join(root, "user");
  const proj = join(root, "agentmbx");
  mkdirSync(join(proj, ".cleo"), { recursive: true }); mkdirSync(user);
  writeFileSync(join(proj, ".cleo", "project-id"), "# CLEO project id\n5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f\n");
  const projA = realpathSync(proj);
  const node = new MbxNode(home, { host: "alpha" });
  createOwnerKey(home, PASS);
  const owner = unlockOwnerKey(home, PASS);
  for (const name of ["agentmbx-lead", "worker", "agentmbx-builder"]) node.registerAgent(name);
  const rec = makeLead({ project: projA, agent: "agentmbx-lead", host: "alpha", ownerPub: owner.publicKey });
  storeLead(node, rec, signData(owner.privateKey, canonical(rec)));
  const msg = node.send({ from: "agentmbx-builder", to: ["agentmbx"], subject: "office note", body: "office body", kind: "request", needs_reply: true, project: projA }).envelope.id;
  node.close();
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const connect = async (agent: string) => {
    const c = new Client({ name: "lc-mcp", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], cwd: projA,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, HOME: user, MBX_CLI: "claude", MBX_AGENT: agent, MBX_NO_DESKTOP: "1" } as Record<string, string> }));
    clients.push(c);
    return c;
  };
  const state = () => { const d = new DatabaseSync(join(home, "mbx.db"), { readOnly: true }); try { return d.prepare("SELECT state FROM deliveries WHERE msg_id=?").all(msg).map((x) => x.state); } finally { d.close(); } };
  return { connect, state };
}

const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<{ structuredContent?: Record<string, unknown>; content: { text: string }[] }>;

test("T977: mbx_project view=context gives the MCP-bound head its context, a non-head no office threads, and marks nothing read", async (t) => {
  const w = world(t);
  const lead = await w.connect("agentmbx-lead");
  const r = await call(lead, "mbx_project", { view: "context" });
  const ctx = r.structuredContent as unknown as Ctx;
  assert.equal(ctx.identity.agent, "agentmbx-lead");
  assert.equal(ctx.identity.is_head, true);
  assert.equal(ctx.threads.office?.unacked, 1, "the head sees its office threads");
  assert.equal(ctx.cleo.resume.status, "not-run");
  assert.match(r.content[0]!.text, /context for agentmbx-lead@alpha \(lead seat holder\)/);
  assert.match(r.content[0]!.text, /Read-only: nothing was acknowledged or marked read/);
  const who = (await call(lead, "mbx_whoami")).structuredContent as { lead_context?: { read: string } };
  assert.equal(who.lead_context?.read, `mbx_project {"view":"context"}`, "whoami names the MCP read");
  await lead.close();

  const worker = await w.connect("worker");
  const n = await call(worker, "mbx_project", { view: "context" });
  const nctx = n.structuredContent as unknown as Ctx;
  assert.equal(nctx.identity.agent, "worker");
  assert.equal(nctx.identity.is_head, false);
  assert.equal(nctx.identity.seat.head?.agent, "agentmbx-lead", "the lead record is shown");
  assert.equal(nctx.threads.office, null, "a non-head gets no office threads");
  assert.ok(nctx.missing.some((m) => /does not hold the lead seat/.test(m)));
  assert.match(n.content[0]!.text, /context for worker@alpha \(not the lead\)/);
  assert.equal(((await call(worker, "mbx_whoami")).structuredContent as { lead_context?: unknown }).lead_context, undefined);
  assert.deepEqual(w.state(), ["delivered"], "nothing marked read");
});
