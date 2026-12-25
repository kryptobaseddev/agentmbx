// T1062: mbx_send commits (and so bumps the recipient's wake) without waiting for a fresh ps read. Its own lease answers from
// memory and the recipient's session from its remembered parent; the other holders' table rows and evidence are only for its
// recipient receipts, which are read after the commit. e2e send-to-wake had gone from 5 ms to 48 ms: one full ps before the commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { fingerprint, generateKeyPair } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");

test("T1062: a send commits while every ps read is held; the receipts read the table and evidence after the commit", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-send-wake-")));
  const project = join(root, "alpha-app");
  mkdirSync(project, { recursive: true });
  const n = new MbxNode(join(root, "home"), { host: "alpha" });
  const kid = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { kid.kill(); n.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const agent of ["reader", "other", "mcp-user"]) n.registerAgent(agent);
  // The recipient's session is this test process, the server's parent (remembered, as an agent's Claude is), like the bench's.
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "reader-session", pid: process.pid, cwd: project });
  // Another agent's lease is held by a process that is neither the server nor its parent: only the server's reads can answer it.
  new IdentityLeases(n.store).claim("other", { pid: kid.pid!, start: inspectLeaseProcess(kid.pid!).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "other-session" });

  const hold = join(root, "hold"), log = join(root, "reads"), violations = join(root, "violations"), hook = join(root, "hook.mjs");
  // Every ps read (process table or evidence) waits while `hold` exists, and is logged as it starts. Nothing reads ps synchronously on the loop.
  writeFileSync(hook, `
    import { loopSeams, procSeams } from ${JSON.stringify(new URL("../src/proc.ts", import.meta.url).href)};
    import { appendFileSync, existsSync } from "node:fs";
    import { isMainThread } from "node:worker_threads";
    procSeams.platform = "darwin";
    loopSeams.guard = true;
    const { ps, psAsync } = procSeams;
    procSeams.ps = (args, o) => { if (isMainThread && loopSeams.depth > 0) appendFileSync(${JSON.stringify(violations)}, "ps " + args.join(" ") + "\\n"); return ps(args, o); };
    procSeams.psAsync = async (args, o) => {
      if (isMainThread) {
        appendFileSync(${JSON.stringify(log)}, (args.join(" ").includes("stat=") ? "evidence" : "table") + "\\n");
        for (let i = 0; i < 1000 && existsSync(${JSON.stringify(hold)}); i++) await new Promise((r) => setTimeout(r, 10));
      }
      return psAsync(args, o);
    };
    process.on("exit", () => { if (isMainThread && loopSeams.violations.length) appendFileSync(${JSON.stringify(violations)}, loopSeams.violations.join("\\n---\\n")); });
  `);
  const client = new Client({ name: "send-wake", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, bin, "mcp"],
    cwd: project, env: { PATH: process.env.PATH!, MBX_HOME: n.home, HOME: root, MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1", MBX_AGENT: "mcp-user", MBX_CLI: "claude" } }));
  try {
    const who = await client.callTool({ name: "mbx_whoami", arguments: {} });
    assert.notEqual(who.isError, true, JSON.stringify(who.content));
    // Past the process table's 2 s window and the evidence cache: before this fix, the send read both before it committed.
    await delay(2_100);
    if (existsSync(log)) unlinkSync(log);
    writeFileSync(hold, "1");
    const sent = client.callTool({ name: "mbx_send", arguments: { to: ["reader"], subject: "wake me", body: "x", kind: "request", needs_reply: true } });
    const delivered = () => n.store.db.prepare("SELECT d.state FROM deliveries d JOIN messages m ON m.id=d.msg_id WHERE d.agent='reader' AND m.subject='wake me'").get();
    let committed = false;
    for (let i = 0; i < 500 && !committed; i++) { committed = delivered() !== undefined; if (!committed) await delay(10); }
    assert.ok(committed, "the send commits while every ps read is held: the wake waits for no process read");
    const reads = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
    for (let i = 0; i < 500 && reads().length < 2; i++) await delay(10);
    assert.deepEqual(reads(), ["evidence", "table"], "the receipts read the process table and the evidence after the commit");
    unlinkSync(hold);
    const result = await sent;
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const recipients = (result.structuredContent as { recipients?: { to: string }[] } | undefined)?.recipients ?? [];
    assert.deepEqual(recipients.map((r) => r.to), ["reader"], "the receipt is still read and returned");
  } finally { if (existsSync(hold)) unlinkSync(hold); await client.close(); }
  assert.equal(existsSync(violations) ? readFileSync(violations, "utf8") : "", "", "no synchronous ps or unprefetched miss inside a tool handler");
});
