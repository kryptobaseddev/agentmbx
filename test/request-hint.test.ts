// T1180: a request hidden in mail that asks for no reply: the sender is told, and the reader finds the mail again.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { slotFor } from "../src/project-mailbox.ts";
import { asksReader } from "../src/request-hint.ts";

const BIN = new URL("../bin/agentmbx.js", import.meta.url).pathname;

function world(t: TestContext) {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-t1180-")), { host: "testhost", bind: "127.0.0.1", port: 0 });
  t.after(() => { n.close(); rmSync(n.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const name of ["boss", "worker"]) n.registerAgent(name);
  return n;
}
const HIDDEN = "The tests are green.\n\nAnother matter: please approve the plan for the second task.";

test("T1180: the text rule finds requests to the reader, in English and German", () => {
  for (const body of [HIDDEN, "Done. May I merge it now?", "I need your decision on the name.", "Merged. Let me know which of the two you want.", "Could you review it? It is small.",
    "Requesting approval to merge PR 5.", "Your approval is needed for PR 5.", "I need approval to merge.", "Please give me your decision.", "Please **approve** it.", "Please give your approval.", "Approval needed: merge PR 5.", "Awaiting approval.", "As I said: please approve the plan.",
    "Decide, and tell me which.", "Deine Freigabe fehlt noch.", "Fertig. Soll ich das jetzt zusammenführen?", "Ich brauche noch deine Freigabe für den Plan.", "Bitte kurz bestätigen."])
    assert.ok(asksReader(body), body);
});

test("T1180: plain statements, quotes, code, offers and answered questions are left alone", () => {
  for (const body of ["Merged as 1234567. The owner approves the packet later.", "> May I merge it?\nYes, merged.", "He wrote \"can you confirm?\" and I did.",
    "Run this:\n```\nread -p 'can you confirm?'\n```\nIt works.", "The prompt is `Do you agree?` now.", "Can you see it? Yes, it is in the log.",
    "You asked: may I merge? It is merged.", "Tell me if you want a copy.", "If you prefer the other one, let me know which.", "Why did it fail? The lock was held.",
    "Please do not reply.", "Please don't answer this.", "We need no reply.", "We need no approval for this.", "Bitte nicht antworten.", "I told t2: let me know when it is merged.", "Approval needed from the owner first.", "I am not waiting for your reply.", "The logs tell me what failed.", "We need an answer from Cloudflare first.",
    "The owner wrote: please confirm the plan. I confirmed it.", "Separately: please restart the daemon.", "Die Freigabe ist da, alles ist fertig.", "Danke, bitte sehr."])
    assert.equal(asksReader(body), null, body);
});

test("T1180: the rule stays fast on long and odd text", () => {
  for (const unit of ["- ", "* * ", "„", "«", "\"a ", "please ", "tell me ", "need a b ", ", ", "\n\n", "```\n", "separately: "]) {
    const body = "Another matter " + unit.repeat(Math.ceil(120_000 / unit.length)), start = performance.now();
    asksReader(body, true);
    assert.ok(performance.now() - start < 3000, JSON.stringify(unit));
  }
});

test("T1180: in a reply, work about another subject is a request too", () => {
  for (const body of ["Merged.\n\nSeparately: please restart the daemon.", "Done.\n\nAnother matter. The log is full, so please rotate it.", "Fertig.\n\nAußerdem: bitte starte den Dienst neu.",
    "Merged.\n\nOn another matter, please review PR 12.", "Done. Separately, please restart the daemon."])
    assert.ok(asksReader(body, true), body);
  for (const body of ["Please restart the daemon.", "Merged.\n\nSeparately: the daemon was restarted.", "Merged.\n\nBy the way, please note the new path."])
    assert.equal(asksReader(body, true), null, body);
});

test("T1180: a send warns once about an unmarked request and names the change; marked and plain mail does not", (t) => {
  const n = world(t);
  const hints = (kind: "message" | "reply" | "status" | "request", body: string, needs_reply = false, from = "worker") => {
    const r = n.send({ from, to: ["boss"], subject: "s", body, kind, needs_reply });
    assert.deepEqual(r.local, ["boss"], "the mail is always sent");
    return r.warnings.filter((w) => w.includes("closes itself when it is read"));
  };
  assert.match(hints("reply", HIDDEN).join("|"), /^[^|]*please approve the plan[^|]*needs_reply: true[^|]*$/);
  assert.match(hints("status", HIDDEN).join(), /kind: request/);
  assert.deepEqual(hints("message", HIDDEN, true), []);
  assert.deepEqual(hints("request", HIDDEN), []);
  assert.deepEqual(hints("message", "The tests are green."), []);
  assert.deepEqual(hints("message", HIDDEN, false, "mbx"), []);
});

test("T1180: the closed list has today's mail that a read closed and nobody answered, newest first, and marks nothing", (t) => {
  const n = world(t);
  const send = (needs_reply = false) => n.send({ from: "worker", to: ["boss"], subject: "s", body: HIDDEN, needs_reply }).envelope.id;
  const [first, answered, second, old, open, acked, unread] = [send(), send(), send(), send(), send(true), send(), send()];
  n.ack(acked!, "boss", "done");
  n.markRead([first, answered, second, old, open].map((id) => ({ id: id! })), "boss");
  n.send({ from: "boss", to: ["worker"], subject: "Re: s", body: "yes", kind: "reply", reply_to: answered });
  n.store.db.prepare("UPDATE deliveries SET updated_at=? WHERE msg_id=?").run(new Date(Date.now() - 25 * 3600_000).toISOString(), old!);
  n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(new Date(Date.now() - 60_000).toISOString(), first!);
  const states = () => n.store.db.prepare("SELECT msg_id, state, note, updated_at FROM deliveries ORDER BY msg_id").all();
  const before = states();
  assert.deepEqual(n.inbox("boss", { closed: true, newest: true }).map((m) => m.id), [second, first]);
  assert.deepEqual(states(), before);
  assert.deepEqual(n.inbox("boss").map((m) => m.id).sort(), [open, unread].sort(), "the plain inbox is unchanged");
});

test("T1180: a project copy counts as answered once anyone but its sender replied", (t) => {
  const n = world(t), slot = slotFor("id:6b2f6a52-9c1e-4d7e-b0a4-5f2a17c3e9d1");
  const { id, thread } = n.send({ from: "worker", to: ["boss"], subject: "s", body: HIDDEN }).envelope;
  n.store.db.prepare("INSERT INTO deliveries (msg_id, agent, state, updated_at, note) VALUES (?,?,'acked',?,'auto: read')").run(id, slot, new Date().toISOString());
  const closed = () => n.inbox(slot, { closed: true }).map((m) => m.id);
  n.send({ from: "worker", to: ["boss"], subject: "s", body: "more", reply_to: id, thread });
  assert.deepEqual(closed(), [id], "the sender's own follow-up is no answer");
  n.send({ from: "boss", to: ["worker"], subject: "s", body: "yes", reply_to: id, thread });
  assert.deepEqual(closed(), []);
});

test("T1180: mbx_send and mbx_reply carry the hint, mbx_inbox closed=true lists the mail", async (t) => {
  const n = world(t);
  const id = n.send({ from: "worker", to: ["boss"], subject: "first", body: HIDDEN }).envelope.id;
  const c = new Client({ name: "test", version: "1" });
  t.after(() => c.close());
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"],
    env: { ...process.env, MBX_HOME: n.home, MBX_AGENT: "boss", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string> }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    return r.structuredContent as { warnings: string[]; messages: { id: string }[] };
  };
  await call("mbx_whoami", {});
  await call("mbx_read", { ids: [id] });
  assert.deepEqual((await call("mbx_inbox", {})).messages, []);
  assert.deepEqual((await call("mbx_inbox", { closed: true })).messages.map((m) => m.id), [id]);
  assert.match((await call("mbx_send", { to: ["worker"], subject: "s", body: HIDDEN })).warnings.join(), /needs_reply: true/);
  assert.match((await call("mbx_reply", { id, body: HIDDEN })).warnings.join(), /needs_reply: true/);
  assert.deepEqual((await call("mbx_inbox", { closed: true })).messages, [], "answered");
});
