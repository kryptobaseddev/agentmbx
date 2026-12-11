// agentmbx/core: the built library (dist/core.js) works end to end from a separate process, the way CLEO imports it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";

const CORE = pathToFileURL(resolve("dist/core.js")).href;

/** Run a script against dist/core.js in a fresh node process (no TypeScript loader involved: plain built JS). */
const run = (home: string, script: string, arg: unknown = null) => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import * as core from ${JSON.stringify(CORE)};
    const arg = JSON.parse(process.argv[1]);
    try { const out = await (async () => { ${script} })(); console.log(JSON.stringify(out ?? null)); }
    catch (e) { console.log(JSON.stringify({ error: { code: e.code ?? null, message: e.message, exit: core.exitCodeFor(e) } })); }
  `, JSON.stringify(arg)], { encoding: "utf8", timeout: 20_000, env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_NO_UPDATE_CHECK: "1" } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
};

test("package.json exports agentmbx and agentmbx/core with types", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(pkg.main, "./dist/core.js");
  assert.equal(pkg.types, "./dist/types/core.d.ts");
  assert.deepEqual(pkg.exports["./core"], { types: "./dist/types/core.d.ts", default: "./dist/core.js" });
  assert.deepEqual(pkg.exports["."], pkg.exports["./core"]);
  assert.match(readFileSync("dist/types/core.d.ts", "utf8"), /export declare function sendMessage/);
  assert.equal(pkg.bin.agentmbx, "bin/agentmbx.js", "the CLI entry is unchanged");
});

test("dist/core.js: send (lease-free and idempotent), inbox, read and ack under a real MCP lease", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-core-export-")), node = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  node.registerAgent("reader", { role: "lead" });
  // status needs no lease
  const st = run(home, "const n = core.openNode(); try { return core.status(n); } finally { n.close(); }");
  assert.equal(st.host, "alpha"); assert.match(st.version, /^\d+\.\d+\.\d+/);

  // a lease-free sender: unverified, gets a receipt token, and the same idempotency key sends once
  const send = "const m = core.openMailbox({ as: 'cleo-worker' }); try { return m.send({ to: arg.to, subject: 'core export', body: 'hello from dist/core.js', kind: 'request', needsReply: true, idempotencyKey: 'k-1' }); } finally { m.close(); }";
  const first = run(home, send, { to: 'reader' });
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  assert.equal(first.duplicate, false); assert.equal(first.unverified, true);
  assert.match(first.receipt_token, /^rt_/);
  assert.ok(first.warnings.some((w: string) => w.startsWith("unverified-sender")));
  const again = run(home, send, { to: 'reader' });
  assert.equal(again.duplicate, true); assert.equal(again.id, first.id, "the same key answers with the original id");
  assert.equal(node.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject='core export'").get()!.n, 1, "sent exactly once");

  // now the reader's MCP session holds its lease
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  const me = (await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string };
  const sid = node.store.db.prepare("SELECT session_id FROM sessions WHERE agent=? AND session_key IS NOT NULL").get(me.agent)!.session_id as string;
  const sel = { cli: "claude", session: sid, as: me.agent };

  // the recipient reads through its lease: inbox, read (marks read), ack
  const inbox = run(home, "const m = core.openMailbox(arg); try { return m.inbox(); } finally { m.close(); }", sel);
  assert.deepEqual(inbox.map((x: { id: string }) => x.id), [first.id]);
  assert.equal(inbox[0].from, "cleo-worker@alpha"); assert.equal(inbox[0].kind, "request"); assert.equal(inbox[0].needs_reply, true);
  const read = run(home, "const m = core.openMailbox(arg); try { return m.read(arg.id); } finally { m.close(); }", { ...sel, id: first.id });
  assert.equal(read.id, first.id); assert.match(read.text, /hello from dist\/core\.js/);
  const ack = run(home, "const m = core.openMailbox(arg); try { return m.ack(arg.id, { note: 'done' }); } finally { m.close(); }", { ...sel, id: first.id });
  assert.deepEqual(ack.acked.length, 1); assert.deepEqual(ack.failed, []);
  assert.deepEqual(run(home, "const m = core.openMailbox(arg); try { return m.inbox(); } finally { m.close(); }", sel), [], "acked mail leaves the inbox");

  // errors keep the CLI's codes: no lease for another session's mailbox, usage errors exit 2
  const denied = run(home, "const m = core.openMailbox({ as: 'someone-else', cli: 'claude', session: arg }); try { return m.inbox(); } finally { m.close(); }", sid);
  assert.ok(denied.error, "reading a mailbox this caller does not hold is refused");
  const usage = run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'x', to: [], subject: 's' }); } finally { n.close(); }");
  assert.equal(usage.error.code, "USAGE_ERROR"); assert.equal(usage.error.exit, 2);
  const unknown = run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'x', to: 'nobody-here', subject: 's' }); } finally { n.close(); }");
  assert.ok(unknown.error, "a typo recipient is refused like the CLI (T205)");
});

test("openNode on an uninitialized home fails with NOT_FOUND (exit 3) instead of creating a store", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-core-empty-"));
  try {
    const r = run(home, "return core.openNode();");
    assert.equal(r.error.code, "NOT_FOUND"); assert.equal(r.error.exit, 3);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
