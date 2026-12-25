// T1026: a fresh session with no identity reads whoami, inbox and handoff first. With 49 claimable project identities and a
// live owner-designated lead, each result stays at most 1,200 bytes (text plus structured content) and says the recovery step
// once, in the text every client sees; the structured content only points there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { noteProject, projectOf, registerIdentity } from "../src/registry.ts";

const BIN = resolve("bin/agentmbx.js");
/** A stand-in provider process: writes its Claude session file, then runs the mbx server (as test/lead-whoami-agree.test.ts). */
const PROVIDER = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const path = require("node:path");
const dir = path.join(process.env.HOME, ".claude/sessions"); fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ sessionId: process.env.TEST_SESSION_ID }));
const c = spawn(process.execPath, [process.env.TEST_BIN, "mcp"], { stdio: "inherit", env: process.env });
c.on("exit", (code) => process.exit(code ?? 0)); process.on("SIGTERM", () => c.kill("SIGTERM"));`;
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

test("unbound whoami, inbox and handoff are each at most 1,200 bytes with a lead and say the recovery step once, in the text (T1026)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1026-")), user = mkdtempSync(join(tmpdir(), "mbx-t1026-home-"));
  const work = join(mkdtempSync(join(tmpdir(), "mbx-t1026-work-")), "crowded");
  mkdirSync(work);
  const project = realpathSync(work);
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => { for (const c of clients) await c.close().catch(() => {}); node.close(); for (const d of [home, user]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const here = projectOf(project)!;
  for (let n = 1; n <= 49; n++) {
    const name = `crowded-role-${String(n).padStart(2, "0")}`;
    registerIdentity(node.store, { name, role: "builder" });
    noteProject(node.store, name, here, true);
  }
  const connect = async (session: string) => {
    const c = new Client({ name: session, version: "test" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", PROVIDER], cwd: project,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, HOME: user, MBX_CLI: "claude", MBX_AGENT: "", MBX_NO_DESKTOP: "1",
        CLAUDE_CODE_MESSAGING_SOCKET: "", TEST_SESSION_ID: session, TEST_BIN: BIN } as Record<string, string> }));
    clients.push(c);
    return c;
  };
  // A live owner-designated lead, so whoami carries a lead, its seat state and a realistic lead_signal.
  const owner = generateKeyPair(), peer = generateKeyPair();
  node.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  node.adoptOwner("ownerhost");
  const lead = await connect("sess-lead");
  assert.notEqual((await lead.callTool({ name: "mbx_identity", arguments: { action: "register", name: "crowded-lead", role: "lead" } })).isError, true);
  const rec = makeLead({ project, agent: "crowded-lead", host: node.host, ownerPub: owner.publicKey });
  storeLead(node, rec, signData(owner.privateKey, canonical(rec)));
  await lead.callTool({ name: "mbx_inbox", arguments: {} });

  const c = await connect("sess-fresh");
  for (const name of ["mbx_whoami", "mbx_inbox", "mbx_handoff"]) {
    const r = await c.callTool({ name, arguments: {} });
    const body = (r.content as { text: string }[]).map(x => x.text).join("\n");
    const structured = r.structuredContent ? JSON.stringify(r.structuredContent) : "";
    const bytes = Buffer.byteLength(body) + Buffer.byteLength(structured);
    console.log(`${name}: ${bytes} bytes`);
    assert.ok(bytes <= 1200, `${name} is ${bytes} bytes`);
    assert.equal(count(body + structured, "no mailbox identity yet"), 1, `${name} says the recovery step once`);
    assert.match(body, /no mailbox identity yet.*"action":"claim".*"action":"register"/s, `${name} says the step in its text`);
    assert.doesNotMatch(structured, /action|mailbox identity/, `${name} structured content only points at the text`);
    assert.equal(count(body + structured, "mbx_identity list"), 1, `${name} points once at mbx_identity list for the rest`);
    const names = new Set((body + structured).match(/crowded-role-\d\d/g));
    assert.ok(names.size >= 1 && names.size <= 5, `${name} names one to five claimable identities (${names.size})`);
    if (r.structuredContent) {
      const s = r.structuredContent as { agent: unknown; unbound: unknown; next: unknown };
      assert.deepEqual([s.agent, s.unbound, s.next], [null, true, "see text"]);
    }
    if (name === "mbx_whoami") {
      const who = r.structuredContent as { lead: { address: string } | null; lead_signal: { signal: string } | null; identity_counts: unknown; project_identities: unknown[] };
      assert.match(String(who.lead?.address), /^crowded-lead@alpha/);
      assert.equal(who.lead_signal?.signal, "ok");
      assert.deepEqual(who.identity_counts, { total: 50, claimable: 49 });
      assert.equal(who.project_identities.length, 5);
    }
  }
});
