// T976: mbx_whoami's lead_state/lead_signal and the CLI lead state read the same store and must agree. whoami runs inside the
// caller's lease write; the lead's holder process was read there with a cold evidence cache, which T968 answers unknown under the
// write lock, so a fresh lead heartbeat showed as "LEAD STALE (unknown)" until a cache happened to be warm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { leadState } from "../src/lead-seat.ts";
import { projectLeadSignal } from "../src/lead-escalation.ts";
import { MbxNode } from "../src/node.ts";

const BIN = resolve("bin/agentmbx.js");
const PROVIDER = `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const path = require("node:path");
const dir = path.join(process.env.HOME, ".claude/sessions"); fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, process.pid + ".json"), JSON.stringify({ sessionId: process.env.TEST_SESSION_ID }));
const c = spawn(process.execPath, [process.env.TEST_BIN, "mcp"], { stdio: "inherit", env: process.env });
c.on("exit", (code) => process.exit(code ?? 0)); process.on("SIGTERM", () => c.kill("SIGTERM"));`;
const json = (r: unknown) => (r as { structuredContent?: Record<string, unknown> }).structuredContent ?? JSON.parse((r as { content: { text: string }[] }).content[0].text);
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map(c => c.text).join("\n");

test("T976 AC1/AC2: whoami of another session reports the same live lead as the CLI lead state, from the same store", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t976-")), user = mkdtempSync(join(tmpdir(), "mbx-t976-home-"));
  const work = join(mkdtempSync(join(tmpdir(), "mbx-t976-work-")), "orbit");
  mkdirSync(work);
  const project = realpathSync(work);
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => { for (const c of clients) await c.close().catch(() => {}); node.close(); for (const d of [home, user]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const owner = generateKeyPair(), peer = generateKeyPair();
  node.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  node.adoptOwner("ownerhost");
  const connect = async (session: string) => {
    const c = new Client({ name: session, version: "test" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", PROVIDER], cwd: project,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, HOME: user, MBX_CLI: "claude", MBX_AGENT: "", MBX_NO_DESKTOP: "1",
        CLAUDE_CODE_MESSAGING_SOCKET: "", TEST_SESSION_ID: session, TEST_BIN: BIN } as Record<string, string> }));
    clients.push(c);
    return c;
  };
  const lead = await connect("sess-lead");
  const reg = await lead.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-lead", role: "lead" } });
  assert.notEqual(reg.isError, true, textOf(reg));
  const rec = makeLead({ project, agent: "orbit-lead", host: node.host, ownerPub: owner.publicKey });
  storeLead(node, rec, signData(owner.privateKey, canonical(rec)));
  await lead.callTool({ name: "mbx_inbox", arguments: {} }); // recent mbx activity: the lead is active

  const verifier = await connect("sess-verifier");
  const vreg = await verifier.callTool({ name: "mbx_identity", arguments: { action: "register", name: "orbit-verifier", role: "verifier" } });
  assert.notEqual(vreg.isError, true, textOf(vreg));
  // Let every process-evidence cache in the verifier's server age out, as after a reconnect.
  await new Promise((r) => setTimeout(r, 1_500));
  const who = json(await verifier.callTool({ name: "mbx_whoami", arguments: {} }));
  // The CLI path: the same store, read outside any lease write.
  const cli = leadState(node, project), signal = projectLeadSignal(node, project, new Date(), {}, cli);
  assert.deepEqual([cli.state, cli.liveness?.state, signal.signal], ["live", "active", "ok"], cli.reason ?? "");
  const brief = who.lead_state as { state: string; evidence: string | null; liveness: string | null; heartbeat_age_s: number | null; epoch: number };
  assert.deepEqual([brief.state, brief.evidence, brief.liveness, brief.epoch], [cli.state, cli.evidence, cli.liveness?.state, cli.epoch], JSON.stringify(who.lead_signal));
  assert.equal((who.lead_signal as { signal: string }).signal, signal.signal);
  assert.ok(brief.heartbeat_age_s !== null && brief.heartbeat_age_s < 600);
});
