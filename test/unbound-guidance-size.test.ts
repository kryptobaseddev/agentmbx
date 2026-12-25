// T1026: a fresh lead with no identity reads whoami, inbox and handoff first. With 49 project identities each result
// stays at most 1,200 bytes (text plus structured content) and carries the recovery string once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { noteProject, projectOf, registerIdentity } from "../src/registry.ts";

const BIN = resolve("bin/agentmbx.js");
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

test("unbound whoami, inbox and handoff are each at most 1,200 bytes and say the recovery step once (T1026)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1026-")), user = mkdtempSync(join(tmpdir(), "mbx-t1026-home-"));
  const project = join(mkdtempSync(join(tmpdir(), "mbx-t1026-work-")), "crowded");
  mkdirSync(project);
  const node = new MbxNode(home, { host: "alpha" });
  const here = projectOf(realpathSync(project))!;
  for (let n = 1; n <= 49; n++) {
    const name = `crowded-role-${String(n).padStart(2, "0")}`;
    registerIdentity(node.store, { name, role: "builder" });
    noteProject(node.store, name, here, true);
  }
  const c = new Client({ name: "t1026", version: "test" });
  t.after(async () => { await c.close().catch(() => {}); node.close(); for (const d of [home, user]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], cwd: project,
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, HOME: user, MBX_CLI: "claude", MBX_AGENT: "", MBX_NO_DESKTOP: "1", CLAUDE_CODE_MESSAGING_SOCKET: "" } as Record<string, string> }));

  const who = await c.callTool({ name: "mbx_whoami", arguments: {} });
  let next = "";
  for (const name of ["mbx_whoami", "mbx_inbox", "mbx_handoff"]) {
    const r = name === "mbx_whoami" ? who : await c.callTool({ name, arguments: {} });
    // whoami and inbox carry their step in next; handoff refuses with the inbox's step as its text
    if (r.structuredContent) next = String((r.structuredContent as { next: string }).next);
    assert.match(next, /no mailbox identity yet/);
    const body = (r.content as { text: string }[]).map(x => x.text).join("\n");
    const structured = r.structuredContent ? JSON.stringify(r.structuredContent) : "";
    const bytes = Buffer.byteLength(body) + Buffer.byteLength(structured);
    console.log(`${name}: ${bytes} bytes`);
    assert.ok(bytes <= 1200, `${name} is ${bytes} bytes`);
    assert.equal(count(body, next) + count(structured, JSON.stringify(next).slice(1, -1)), 1, `${name} carries the recovery string once`);
    assert.equal(count(body + structured, "mbx_identity list"), 1, `${name} points once at mbx_identity list for the rest`);
    const names = new Set((body + structured).match(/crowded-role-\d\d/g));
    assert.ok(names.size <= 5, `${name} names at most five identities (${names.size})`);
    if (r.structuredContent) assert.deepEqual([(r.structuredContent as { agent: unknown }).agent, (r.structuredContent as { unbound: unknown }).unbound], [null, true]);
  }
  const brief = who.structuredContent as { identity_counts: { total: number; claimable: number } };
  assert.deepEqual(brief.identity_counts, { total: 49, claimable: 49 });
});
