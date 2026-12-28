// axiom-dev-duet field report (2026-12-11), lessons 9, 11, 12 and 16:
//  T780 a follow-up on your own message goes to its recipients, not back to you;
//  T781 a delivery that reaches read or acked drops the "stalled" wake note, so the signed receipt does not say "read, stalled";
//  T782 receipts --wait keeps polling through a busy store instead of exiting STORE_BUSY;
//  T785 a same-owner wake refused for relay depth says how to lift it, and the sender is told where its depth came from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import type { Envelope } from "../src/envelope.ts";
import { waitForReceipts, type MessageReceipts } from "../src/receipt-query.ts";
import { MAX_HOP } from "../src/policy.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { projectOf } from "../src/registry.ts";
import { canonical, signData } from "../src/crypto.ts";

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
const BIN = join(import.meta.dirname, "../bin/agentmbx.js");
const envOf = (n: MbxNode, id: string): Envelope => JSON.parse(n.message(id)!.envelope) as Envelope;

function world(t: { after: (fn: () => void | Promise<void>) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-duet-"));
  const n = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => { for (const c of clients) await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const session = async (name: string) => {
    const c = new Client({ name: `duet-${name}`, version: "1" });
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: name, MBX_NO_DESKTOP: "1", MBX_SESSION_SOCKET: "0" };
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [BIN, "mcp"], env: env as Record<string, string> }));
    clients.push(c);
    await c.callTool({ name: "mbx_whoami", arguments: {} });
    return (tool: string, args: Record<string, unknown>) => c.callTool({ name: tool, arguments: args }) as Promise<Result>;
  };
  return { n, session };
}
const ok = <T>(r: Result): T => { assert.notEqual(r.isError, true, r.content.map((c) => c.text).join("\n")); return r.structuredContent as T; };

test("T780 mbx_send {id} and mbx_reply on your own message go to its recipients; a self-addressed note stays with you", async (t) => {
  const { n, session } = world(t);
  const duet = await session("duet");
  await session("grok");
  await session("optimizer");
  const hello = ok<{ id: string }>(await duet("mbx_send", { to: ["grok", "optimizer"], subject: "hello", body: "first" }));
  const followUp = ok<{ id: string; to: string; note?: string }>(await duet("mbx_send", { id: hello.id, body: "one more thing" }));
  const e = envOf(n, followUp.id);
  assert.deepEqual([...e.to].sort(), ["grok", "optimizer"], "the follow-up goes to the original recipients");
  assert.equal(e.reply_to, hello.id);
  assert.equal(e.thread, hello.id);
  assert.match(followUp.note ?? "", /you sent .* so this follow-up goes to its recipients: grok, optimizer/);
  const viaReply = ok<{ id: string }>(await duet("mbx_reply", { id: hello.id, body: "and another" }));
  assert.deepEqual([...envOf(n, viaReply.id).to].sort(), ["grok", "optimizer"]);
  // Nobody but the caller: the note stays with the caller, as before.
  const memo = ok<{ id: string }>(await duet("mbx_send", { to: ["duet"], subject: "memo", body: "to self" }));
  const memoReply = ok<{ id: string; note?: string }>(await duet("mbx_reply", { id: memo.id, body: "still me" }));
  assert.ok(envOf(n, memoReply.id).to.every((a) => a === "duet@alpha" || a === "duet"));
  assert.doesNotMatch(memoReply.note ?? "", /follow-up goes to its recipients/);
  // Replying to someone else's message is unchanged.
  const grokMsg = n.send({ from: "grok", to: ["duet"], subject: "ping", body: "x" }).envelope;
  const back = ok<{ id: string; to: string }>(await duet("mbx_reply", { id: grokMsg.id, body: "pong" }));
  assert.equal(back.to, "grok@alpha");
});

test("T781 reaching read or acked clears a 'stalled' note; other notes and earlier states keep theirs", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-duet-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  n.registerAgent("grok"); n.registerAgent("duet");
  const note = (id: string) => (n.store.db.prepare("SELECT state, note FROM deliveries WHERE msg_id=? AND agent='grok'").get(id) as { state: string; note: string | null });
  const a = n.send({ from: "duet", to: ["grok"], subject: "a", body: "x" }).envelope.id;
  n.setDelivery(a, "grok", "notified", "stalled");
  assert.deepEqual({ ...note(a) }, { state: "notified", note: "stalled" });
  n.setDelivery(a, "grok", "read");
  assert.deepEqual({ ...note(a) }, { state: "read", note: null }, "read after a stalled wake is just read");
  const b = n.send({ from: "duet", to: ["grok"], subject: "b", body: "x" }).envelope.id;
  n.setDelivery(b, "grok", "notified", "stalled");
  n.setDelivery(b, "grok", "acked");
  assert.equal(note(b).note, null);
  const c = n.send({ from: "duet", to: ["grok"], subject: "c", body: "x" }).envelope.id;
  n.setDelivery(c, "grok", "notified", "desktop");
  n.setDelivery(c, "grok", "read");
  assert.equal(note(c).note, "desktop", "only the stalled note is cleared");
  const d = n.send({ from: "duet", to: ["grok"], subject: "d", body: "x" }).envelope.id;
  n.setDelivery(d, "grok", "notified", "stalled");
  n.setDelivery(d, "grok", "read", "metadata");
  assert.equal(note(d).note, "metadata", "an explicit note still wins");
});

test("T781 the receipt queued for a paired sender's host carries no 'stalled' note once read", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-duet-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  n.registerAgent("grok");
  // A message from a paired host, stored as received (origin is the peer), so the receipt_outbox triggers fire.
  const id = "01M9K5C8SXNMD806N5BDQ4XGM9";
  const env = { id, from: "duet@beta", to: ["grok"], subject: "hello", body: "x", kind: "message", ts: new Date().toISOString(), thread: id, meta: {} };
  n.store.db.prepare("INSERT INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at) VALUES (?,?,?,?,NULL,'message','hello','x',?,'beta','verified',NULL,?)")
    .run(id, env.ts, env.from, id, JSON.stringify(env), env.ts);
  n.store.addDelivery(id, "grok");
  n.setDelivery(id, "grok", "notified", "stalled");
  n.setDelivery(id, "grok", "read");
  const rows = n.store.db.prepare("SELECT state, note FROM receipt_outbox WHERE msg_id=? ORDER BY seq").all(id) as { state: string; note: string | null }[];
  assert.deepEqual(rows.map((r) => [r.state, r.note]), [["delivered", null], ["notified", "stalled"], ["read", null]]);
});

test("T782 waitForReceipts keeps polling through a busy store and still throws other errors", async () => {
  const receipts = (state: string): MessageReceipts => ({
    recipients: [{ address: "grok@beta", state }], summary: { total: 1, delivered: 1, read: Number(state === "read"), acked: 0 },
  } as unknown as MessageReceipts);
  const busy = (e: unknown) => (e as { code?: string }).code === "STORE_BUSY";
  const noSleep = async () => {};
  let calls = 0;
  const flaky = () => {
    calls++;
    if (calls === 2) throw Object.assign(new Error("locked"), { code: "STORE_BUSY" });
    return receipts(calls >= 3 ? "read" : "delivered");
  };
  const r = await waitForReceipts(flaky, "read", 60_000, busy, noSleep);
  assert.equal(r.done, true);
  assert.equal(calls, 3);
  // Busy until the deadline: the last good receipts come back, not a throw.
  let n = 0;
  const alwaysBusy = () => { if (n++ === 0) return receipts("delivered"); throw Object.assign(new Error("locked"), { code: "STORE_BUSY" }); };
  const timedOut = await waitForReceipts(alwaysBusy, "read", 30, busy, (ms) => new Promise((ok) => setTimeout(ok, Math.max(ms, 5))));
  assert.equal(timedOut.done, false);
  assert.equal(timedOut.receipts.recipients[0]!.state, "delivered");
  // Anything else is still an error.
  let m = 0;
  const broken = () => { if (m++ === 0) return receipts("delivered"); throw new Error("boom"); };
  await assert.rejects(waitForReceipts(broken, "read", 60_000, busy, noSleep), /boom/);
});

test("T785 a same-owner wake refused for depth names the remedy", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-duet-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  n.registerAgent("duet"); n.registerAgent("chief");
  const deep = n.send({ from: "duet", to: ["chief"], subject: "addendum", body: "x", hop: MAX_HOP + 7 }).envelope;
  const d = n.wakeDecision(n.message(deep.id)!, "chief");
  assert.equal(d.allowed, false);
  assert.match(d.reason, new RegExp(`relay depth ${MAX_HOP + 7} exceeds ${MAX_HOP}`));
  assert.match(d.reason, /sender's next typed prompt resets its depth/);
  assert.match(d.reason, /agentmbx policy wake chief/);
});

test("T785 mbx_send says which read message set a depth past the same-owner default", async (t) => {
  const { n, session } = world(t);
  const duet = await session("duet");
  await session("chief");
  n.registerAgent("optimizer");
  // Another agent's own chain is already at hop 11 when it starts a new thread with duet.
  const deep = n.send({ from: "optimizer", to: ["duet"], subject: "CI queue item 1", body: "x", hop: 11 }).envelope;
  ok(await duet("mbx_read", { ids: [deep.id] }));
  const sent = ok<{ id: string; warnings: string[] }>(await duet("mbx_send", { to: ["chief"], subject: "addendum", body: "y" }));
  assert.equal(envOf(n, sent.id).meta.hop, 12);
  const w = sent.warnings.find((x) => x.startsWith("relay depth 12: inherited from optimizer@alpha"));
  assert.ok(w, sent.warnings.join("\n"));
  assert.match(w, new RegExp(`message ${deep.id}, hop 11`));
  assert.match(w, /your user's next prompt resets it/);
});

test("B7 an owner-designated project lead starts its own sends at depth 0; a member still inherits", async (t) => {
  const { n, session } = world(t);
  createOwnerKey(n.home, "test-only-passphrase");
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  const hub = await session("hub");
  const member = await session("member");
  n.registerAgent("worker");
  // The MCP sessions run in this checkout, so that is their project.
  const rec = makeLead({ project: projectOf(process.cwd())!, agent: "hub", host: n.host, ownerPub: owner.publicKey });
  assert.equal(storeLead(n, rec, signData(owner.privateKey, canonical(rec))).agent, "hub");
  const deep = n.send({ from: "worker", to: ["hub", "member"], subject: "status", body: "x", hop: 49 }).envelope;
  ok(await hub("mbx_read", { ids: [deep.id] }));
  ok(await member("mbx_read", { ids: [deep.id] }));
  const fromLead = ok<{ id: string; warnings?: string[] }>(await hub("mbx_send", { to: ["member"], subject: "next task", body: "y" }));
  assert.equal(envOf(n, fromLead.id).meta.hop ?? 0, 0, "the lead's send does not inherit depth 49");
  assert.equal((fromLead.warnings ?? []).some((w) => w.startsWith("relay depth")), false);
  const fromMember = ok<{ id: string }>(await member("mbx_send", { to: ["hub"], subject: "fwd", body: "z", }));
  // The member read worker's hop-49 mail (worker is not a recipient), so its send is one further.
  assert.equal(envOf(n, fromMember.id).meta.hop, 50);
});
