// T1062 review: a send's receipts are read after a second prefetch. When that send is also the call that starts a build handover,
// the handover must wait until the call's result is written: the message is committed, so a lost answer invites a resend.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { fingerprint, generateKeyPair } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";

test("T1062: the mbx_send that starts a build handover still answers its client", async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-hs-")), install = join(root, "install"), home = join(root, "mail");
  mkdirSync(install);
  for (const path of ["bin", "dist", "package.json"]) cpSync(resolve(path), join(install, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(install, "node_modules"), "dir");
  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "hs", version: "1" });
  const kid = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(async () => { kid.kill(); await client.close().catch(() => {}); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  node.registerAgent("other"); node.registerAgent("reader");
  // A holder that is neither the server nor its parent, so the receipts' prefetch must spawn ps.
  new IdentityLeases(node.store).claim("other", { pid: kid.pid!, start: inspectLeaseProcess(kid.pid!).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "other-session" });
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: root, MBX_HOME: home, MBX_AGENT: "hs-sender", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(install, "bin/agentmbx.js"), "mcp"], env }));
  assert.notEqual((await client.callTool({ name: "mbx_whoami", arguments: {} })).isError, true);
  await delay(2_200); // the evidence and table caches age out
  appendFileSync(join(install, "dist/cli.js"), "\n// deployed build\n");
  const r = await client.callTool({ name: "mbx_send", arguments: { to: ["reader"], subject: "handover", body: "x" } }, undefined, { timeout: 8_000 })
    .then((x) => ({ ok: true as const, x }), (e: unknown) => ({ ok: false as const, e: String(e) }));
  const stored = node.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject='handover'").get() as { n: number };
  assert.equal(stored.n, 1, "the send committed once");
  assert.ok(r.ok && r.x.isError !== true, `the committed send's own answer reaches the client: ${JSON.stringify(r).slice(0, 300)}`);
});
