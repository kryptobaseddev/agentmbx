// T902: a forwarded backlog must not hide current work or force acknowledgements.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { moveUnread } from "../src/identity-cleanup.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-backlog-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const agent of ["reader", "prior", "sender", "other"]) n.registerAgent(agent, {});
  const send = (to: string, from = "sender") => n.send({ from, to: [to], subject: "work", body: "test" }).envelope;
  return { n, home, send };
}

test("a newest window reaches fresh work behind 201 forwarded messages without clearing them", t => {
  const { n, send } = fixture(t);
  for (let i = 0; i < 201; i++) send("prior");
  assert.equal(n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "owner" })).moved, 201);
  n.store.db.prepare("UPDATE messages SET ts=?").run("2020-01-01T00:00:00.000Z");
  const fresh = send("reader", "other");
  const before = n.unreadCount("reader");
  assert.deepEqual([before, n.importedCount("reader")], [1, 201], "T913: the forwarded backlog is counted apart from live work");
  assert.ok(!n.inbox("reader", { limit: 200 }).some(m => m.id === fresh.id));
  assert.deepEqual(n.inbox("reader", { newest: true, limit: 1 }).map(m => m.id), [fresh.id]);
  assert.deepEqual(n.inbox("reader", { from: "other", limit: 1 }).map(m => m.id), [fresh.id]);
  assert.equal(n.unreadCount("reader"), before);
  assert.deepEqual(n.projectInboxes("reader", { newest: true }), [], "no project access outside a held lease");
});

test("since is inclusive, deterministic for ties and never reveals another mailbox", t => {
  const { n, send } = fixture(t);
  const a = send("reader"), b = send("reader");
  send("other");
  const since = "2026-01-02T00:00:00.000Z";
  n.store.db.prepare("UPDATE messages SET ts=?").run(since);
  const ids = [a.id, b.id].sort();
  assert.deepEqual(n.inbox("reader", { newest: true, since }).map(m => m.id), [...ids].reverse());
  assert.deepEqual(n.inbox("reader", { since: "2026-01-02T00:00:00.001Z" }), []);
  assert.throws(() => n.inbox("reader", { since: "invalid" }), { code: "USAGE_ERROR" });
  assert.throws(() => n.inbox("reader", { since: "2026-02-30T00:00:00Z" }), { code: "USAGE_ERROR" });
  n.ack(b.id, "reader");
  assert.deepEqual(n.inbox("reader", { newest: true }).map(m => m.id), [a.id]);
  assert.deepEqual(n.inbox("reader", { newest: true, all: true }).map(m => m.id), [...ids].reverse());
});

test("MCP, leased CLI and the Cleo library select the same newest ID", async t => {
  const { n, home, send } = fixture(t);
  const old = send("reader");
  const latest = send("reader");
  n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run("2020-01-01T00:00:00.000Z", old.id);
  const env = { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1",
    AGENTMBX_DEV: "1" } as Record<string, string>;
  const client = new Client({ name: "claude", version: "test" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
    await client.callTool({ name: "mbx_whoami", arguments: {} });
    const session = n.store.db.prepare("SELECT session_id FROM sessions WHERE agent='reader' AND session_key IS NOT NULL").get()!.session_id as string;
    const selection = { as: "reader", cli: "claude", session };
    const before = () => n.store.db.prepare("SELECT * FROM deliveries ORDER BY msg_id,agent").all();
    const initial = before();
    const list = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: "mbx_inbox", arguments: args });
      assert.notEqual(r.isError, true);
      return (r.structuredContent as { messages: { id: string }[] }).messages.map(m => m.id);
    };
    assert.deepEqual(await list({ limit: 1 }), [old.id]);
    const cut = await client.callTool({ name: "mbx_inbox", arguments: { limit: 1 } });
    const { left_out } = cut.structuredContent as { left_out: { count: number; messages: { id: string }[] } };
    assert.deepEqual([left_out.count, left_out.messages.map(m => m.id)], [1, [latest.id]]);
    assert.match(JSON.stringify(cut.content), new RegExp(`1 more not listed above.*${latest.id}`));
    const whole = await client.callTool({ name: "mbx_inbox", arguments: {} });
    assert.deepEqual([(whole.structuredContent as { left_out?: unknown }).left_out, /not listed above/.test(JSON.stringify(whole.content))], [undefined, false]);
    assert.deepEqual(await list({ limit: 1, newest: true }), [latest.id]);
    assert.deepEqual(await list({ since: latest.ts }), [latest.id]);
    const cli = spawnSync(process.execPath, [bin, "inbox", "--as", "reader", "--cli", "claude", "--session", session,
      "--json", "--newest", "--limit", "1", "--since", latest.ts], { env, encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).map((m: { id: string }) => m.id), [latest.id]);
    // The CLI and library run as siblings of the MCP process under its provider's lease.
    const core = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { openMailbox } from ${JSON.stringify(new URL("../src/core.ts", import.meta.url).href)};
      const mail = openMailbox(JSON.parse(process.argv[1]));
      try { console.log(JSON.stringify(mail.inbox({ newest: true, limit: 1 }).map(m => m.id))); }
      finally { mail.close(); }
    `, JSON.stringify(selection)], { env, encoding: "utf8" });
    assert.equal(core.status, 0, core.stderr);
    assert.deepEqual(JSON.parse(core.stdout), [latest.id]);
    const unsafe = spawnSync(process.execPath, [bin, "ack", "--as", "reader", "--cli", "claude", "--session", session,
      "--all", "--since", latest.ts], { env, encoding: "utf8" });
    assert.equal(unsafe.status, 2, unsafe.stderr);
    assert.match(unsafe.stderr, /specific IDs/);
    assert.deepEqual(before(), initial);
  } finally { await client.close(); }
});

test("T1167: a page shorter than the backlog names what it left out: the newest, and urgent mail and requests of the last hour", t => {
  const { n, send } = fixture(t), at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const age = (id: string, minutes: number) => n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(at(minutes), id);
  const old = Array.from({ length: 4 }, (_, i) => { const id = send("reader").id; age(id, 9000 - i); return id; });
  const stale = n.send({ from: "sender", to: ["reader"], subject: "old request", body: "b", needs_reply: true }).envelope.id;
  const asked = n.send({ from: "sender", to: ["reader"], subject: "request", body: "b", needs_reply: true }).envelope.id;
  const urgent = n.send({ from: "sender", to: ["reader"], subject: "urgent", body: "b", urgent: true }).envelope.id;
  const alert = n.send({ from: "sender", to: ["reader"], subject: "alert", body: "b", kind: "alert" }).envelope.id;
  const plain = send("reader").id;
  age(stale, 61); age(asked, 50); age(urgent, 49); age(alert, 48); age(plain, 47);
  const fresh = Array.from({ length: 5 }, (_, i) => { const id = send("reader").id; age(id, 40 - i); return id; });
  const page = n.inbox("reader", { limit: 4 });
  assert.deepEqual(page.map(m => m.id), old, "the page itself is still the oldest mail");
  const left = n.inboxLeftOut("reader", { limit: 4 }, page)!;
  assert.equal(left.count, 10);
  assert.deepEqual(left.messages.map(m => m.id), [...fresh].reverse().concat(alert, urgent, asked));
  assert.equal(n.inboxLeftOut("reader", { limit: 14 }, n.inbox("reader", { limit: 14 })), null, "everything fits");
  assert.equal(n.inboxLeftOut("reader", { limit: 4, newest: true }, n.inbox("reader", { limit: 4, newest: true })), null);
  const nearly = n.inbox("reader", { limit: 13 });
  assert.deepEqual(n.inboxLeftOut("reader", { limit: 13 }, nearly)!.messages.map(m => m.id), [fresh[4]], "nothing is named twice");
});
