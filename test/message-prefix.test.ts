import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";

test("hidden prefix collisions neither disclose IDs nor hide a visible message", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-prefix-")), n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const hidden = Array.from({ length: 9 }, () => n.send({ from: "other", to: ["private"], subject: "secret", body: "secret" }).envelope.id);
  const own = n.send({ from: "sender", to: ["reader"], subject: "visible", body: "visible" }).envelope.id;
  const prefix = own.slice(0, 6); assert.ok(hidden.every(id => id.startsWith(prefix)));
  assert.throws(() => n.read(prefix, "stranger"), { code: "NOT_FOUND" });
  assert.throws(() => n.ack(prefix, "stranger"), { code: "NOT_FOUND" });
  assert.equal(n.read(prefix, "reader").id, own);
  assert.equal(n.read(prefix, "sender").id, own);
  // T958: the id index bounds the search; the match stays LIKE's case-insensitive prefix, and a wildcard is still a wildcard.
  assert.equal(n.read(own.toLowerCase(), "reader").id, own);
  assert.equal(n.read(`${own.slice(0, 25)}_`, "reader").id, own);
  assert.equal(n.ack(prefix, "reader"), own);
  n.linkIdentity("shell", "primary");
  const shell = n.send({ from: "sender", to: ["shell"], subject: "linked", body: "linked" }).envelope.id;
  assert.throws(() => n.read(prefix, "primary"), { code: "NOT_FOUND" });
  assert.equal(n.read(prefix, "shell").id, shell);
  const second = n.send({ from: "sender", to: ["reader"], subject: "second", body: "second" }).envelope.id;
  assert.throws(() => n.read(prefix, "reader"), (e: Error & { code?: string }) => e.code === "AMBIGUOUS" && e.message.includes(own) && e.message.includes(second) && hidden.every(id => !e.message.includes(id)));
});

test("MCP and scoped CLI thread/reply paths resolve only visible prefixes", async (t) => {
  // Message ids are ULIDs: their first 6 characters encode the send time in ~17.5-minute buckets. Freeze this process's Date at
  // the start of a bucket so the hidden mail and the later visible message always share the prefix, even on a slow runner.
  const BUCKET = 32 ** 4;
  t.mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / BUCKET) * BUCKET + 1000 });
  const home = mkdtempSync(join(tmpdir(), "mbx-prefix-tools-")), n = new MbxNode(home, { host: "alpha" });
  const c = new Client({ name: "prefix-test", version: "1" }), bin = join(import.meta.dirname, "../bin/agentmbx.js");
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const hidden = Array.from({ length: 9 }, () => n.send({ from: "other", to: ["private"], subject: "secret", body: "secret" }).envelope.id);
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "reader", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
  const prefix = hidden[0].slice(0, 6);
  const call = (name: string, args: Record<string, unknown>) => c.callTool({ name, arguments: args });
  for (const [name, args] of [["mbx_read", { ids: [prefix] }], ["mbx_ack", { ids: [prefix] }], ["mbx_reply", { id: prefix, body: "reply" }], ["mbx_thread", { id: prefix }]] as const) {
    const out = JSON.stringify(await call(name, args));
    assert.ok(hidden.every(id => !out.includes(id)), `${name} exposed hidden IDs`);
    assert.doesNotMatch(out, /ambiguous|matches 6/i);
  }
  const denied = spawnSync(process.execPath, [bin, "send", "--as", "reader", "--to", "receiver", "--reply-to", prefix, "-m", "reply"], { env, encoding: "utf8" });
  assert.equal(denied.status, 3); assert.ok(hidden.every(id => !denied.stderr.includes(id)));
  const own = n.send({ from: "sender", to: ["reader"], subject: "visible", body: "visible-body", kind: "request" }).envelope.id; // T765: a work kind stays unacked after the read
  assert.ok(own.startsWith(prefix));
  const thread = await call("mbx_thread", { id: prefix }); assert.notEqual(thread.isError, true); assert.match(JSON.stringify(thread), /visible-body/);
  const cli = spawnSync(process.execPath, [bin, "thread", prefix, "--as", "reader"], { env, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr); assert.match(cli.stdout, /visible-body/); assert.doesNotMatch(cli.stdout, /secret/);
  const ack = spawnSync(process.execPath, [bin, "ack", "--thread", prefix, "--as", "reader"], { env, encoding: "utf8" });
  assert.equal(ack.status, 0, ack.stderr); assert.match(ack.stdout, new RegExp(own));
});

test("v2 import ids (lowercase v2-<raw>) still resolve by short prefix", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-prefix-v2-")), n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // The same envelope shape importV2 (src/cli.ts) stores.
  const e = { v: 3, id: "v2-legacy-one", ts: new Date().toISOString(), from: "old@legacy", to: ["reader"], thread: "v2-legacy-one", reply_to: null,
    kind: "message", subject: "legacy", body: "legacy", needs_reply: false, refs: [], meta: { mentions: [], directives: [], tags: [], task_refs: [] }, authority: null, enc: null } as never;
  n.store.insertMessage(e, "legacy", "legacy", null); n.store.addDelivery("v2-legacy-one", "reader", "delivered", null);
  for (const p of ["v", "V", "v2", "v2-", "v2-leg", "V2-LEG"]) assert.equal(n.read(p, "reader").id, "v2-legacy-one", p);
});
